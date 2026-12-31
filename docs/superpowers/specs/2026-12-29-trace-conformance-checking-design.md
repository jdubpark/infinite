# Independent trace conformance checkers for host state machines

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b). Companion research: docs/research/buzz-communication-stack.md.

## Decision

Infinite adds a runtime trace conformance layer for three host state machines: permission delivery, Git delivery and reconciliation, and Sprite worker ownership. Product code emits structured `TraceStep` records through a `ConformanceTracer` seam. Production uses `NOOP_TRACER`, which records nothing. Seeded simulators and focused tests attach a `MemoryTraceSink`. A pure replay function, `checkTrace(trace, scenario)`, replays each recorded trace against its own copy of the protocol rules. It never imports the product modules that produced the trace.

The checker reports the first failure in one of seven classes: `IllegalTransition`, `StateMismatch`, `AuthorityStale`, `DuplicateDispatch`, `MissingObservation`, `ForbiddenTransition`, and `CoverageBreach`. It rejects an empty trace and a scenario with no required observations, so a seam that stops emitting cannot pass. Each machine defines explicit early-refusal and crash-prefix rules. A legal early refusal or a crash cut between two durable writes passes. A dropped step fails.

Every invariant has at least one red mutant that must fail the checker with a named class. The checker tests run in `npm run check` on the enrolled cloud runner. The design is modeled on Buzz's `buzz-conformance` crate ([`checker.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-conformance/src/checker.rs), [`git_land.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-conformance/src/git_land.rs), [`TRACE_SCHEMA.md`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-conformance/TRACE_SCHEMA.md), [`LIMITS.md`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-conformance/LIMITS.md)). Its scope boundaries are stated in [Limits](#limits).

## Why trace conformance, and what it does not replace

Infinite already has two verification layers. This design adds a third layer between them and leaves both in place.

`packages/host/src/behavior-checker.ts` checks a declared finite model. A model lists control states, finite variables, guarded transitions, and safety properties. `checkBehaviorModel` explores the model breadth first and returns the shortest counterexample (`docs/behavior-verification.md`). The result describes the model. It says nothing about whether the TypeScript in `permission-delivery.ts` follows that model. Buzz's Verus gate works at a different level. Verus proves that the executable Rust `decide(i) -> bool` in [`crates/buzz-git-gate/src/lib.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-git-gate/src/lib.rs) equals its policy specification. Infinite has no proof of that kind for any TypeScript function, and this design does not claim one.

The seeded simulators under `tests/` drive real product code with generated operations and faults. They check named invariants against world state after each step (`docs/adr/0018-test-harness-and-verification-invariants.md`, section 3). Examples are `tests/team-run-sim.test.ts` with `tests/fixtures/team-run-sim.ts` (I1 to I7), `tests/verdict-crash-sim.test.ts`, `tests/outcome-projector-sim.test.ts` (P1 to P8), and `tests/search-engine-sim.test.ts` (S0 to S14). Two gaps remain:

1. A state invariant sees the end state of a step. Many delivery bugs leave the same end state as correct code. A provider answer sent before the intent row was durable looks identical to a correct delivery once both writes land. Only the order of decisions shows the bug.
2. A simulator oracle often reads the same records the product writes. If the product writes a wrong lineage or a wrong ledger state, the oracle can read the wrong value and agree with it.

A trace checker addresses both gaps. It sees every decision in order, it keeps its own model of the durable state, and it compares that model with read-back observations that the simulator harness takes from storage. It reuses the simulator's operations and faults. Each layer catches a different class of error:

| Layer | Input | What a pass means | What it cannot see |
|---|---|---|---|
| `behavior-checker.ts` | A declared finite model | Every reachable state of the model satisfies the declared safety properties | Whether the running code follows the model |
| Seeded simulators | Real product code with generated faults | The named state invariants held after every simulated step of the seeds that ran | Wrong decision order that leaves a correct end state; an oracle that reads the product's own wrong record |
| Trace checker (this design) | Decision traces from real product code under the simulators | Every recorded decision was legal, in order, under current authority, and matched the harness's read-back of storage | Paths that did not run; behavior outside the armed seams; bugs shared by the checker's rules and the product |
| Verus (Buzz only) | Executable Rust and its specification | The function equals its specification for all inputs | Anything outside the proved function |

The trace checker reports a failure to the test that ran the simulator. It never feeds back into a product decision.

## Current state at 0ac5a92b

### Permission delivery

`InteractivePermissionDelivery.run` in `packages/host/src/permission-delivery.ts` reads the ledger first (L164 to L166). If the request id is in `this.unknown`, or the prior ledger state is `intent`, `uncertain`, or `receipt`, the method checks the live prompt and returns `undeliverable` or `stale` with `delivery: "uncertain"`. It never decides again and never resends (L167 to L173). Otherwise it checks the prompt, calls `pipeline.decide`, and routes `allow` and `reject` to `deliver`.

`deliver` runs a live check, `pipeline.applicable(decisionId, request)`, the destructive strong verdict rule, and the one-shot option check (L200 to L220). Each early return writes a journal record through `pipeline.recordDelivery` and leaves the ledger untouched. It then writes the ledger `intent` row and the journal `intent` record as two separate calls (L223 to L224). If either call throws, it tries to write a ledger `refusal` row (L226). It adds the id to `this.unknown`, registers the target in `delivering`, and awaits `target.answer(option, decisionId, notice, current)`, where `current` repeats the `applicable` check (L229 to L235). It maps the answer to `receipt`, `refusal`, or `uncertain`, writes the ledger, writes the journal, and clears `this.unknown` only if the ledger write succeeded (L236 to L240).

`pipeline.applicable` compares the decision's authority hash with the current one. That hash includes the halt epoch (`permission-pipeline.ts`, L182). `spec-perm-delivery` replaces the two separate intent writes and the two separate terminal writes with two SQLite transactions (Commit 1 and Commit 2). It also writes each refusal or stale outcome in `deliver`, and the stale outcome after a confirmed refusal, to the ledger and the journal in one `EvidenceStore.write`, so the ledger state always equals the latest journal record. This checker treats that design as the reference behavior. It also runs against the 0ac5a92b code, which fails rule PD7 (see [Red mutants](#red-mutant-table)).

### Git delivery and reconciliation

`packages/host/src/delivery-review.ts` holds pure functions with no I/O. `advanceDeliveryReviewLineage`, `includeDeliveryReviewContributors`, `rebaseDeliveryReviewLineage`, and `inheritDeliveryReviewLineage` compute the set of author model families at an integration head. Each function marks the lineage `unknown` when it cannot prove the set. `automaticMergeReviewReason` returns `reviewer-family-required` unless the checks passed at the head, the review approved the current revision, the approval names the current head, revision, and round, the lineage is known and non-empty, and the reviewer's family is outside the lineage (L109 to L130). `assertReviewedDelivery` refuses publication when the delivery policy digest changed, the head is not checked and approved, or the delivery branch is unknown (L22 to L28).

`TeamLauncher` calls `assertDelivery` and `holdAutomaticMerge` before a delivery member starts. `holdAutomaticMerge` moves the run to `ready-for-review` when the cross-family reason applies, and it refuses with `delivery-reconciliation-required` while an earlier attempt is unresolved (`team-launcher.ts`, L164 to L176). The launcher then records `stored.deliveryAttempt = deliveryAttempt(run, member, stored.deliveryAttempt)` (L844 to L848). `deliveryAttempt` in `relay-delivery.ts` (L22 to L25) refuses a different member, revision, or head while an attempt is unresolved. A delivery provider that stops at a limit with an unresolved attempt blocks the run with `delivery-reconciliation-required` (`team-launcher.ts`, L390 to L392).

`TeamConsumer` validates a `delivery` report against the reviewed head, the attempt, the recovery record, and the pull request URL (`team-consumer.ts`, L574 to L588). After validation it sets `run.status = "merged"` and records the event "This is agent-reported delivery evidence, not proof of product impact" (L638 to L643). A `delivery-reconciliation` report must name the pinned repository, branch, reviewed head, and current attempt. Its `disposition` (`no-publication`, `owned-branch`, `pull-request`) must agree with `remoteHeadCommit` and `pullRequestUrl` (L425 to L450). `TeamPublisher.startPublication` keeps the earlier published commit when a publish fails, records `failure.commit`, and retries with exponential backoff capped at one hour (`team-publisher.ts`, L98 to L113). `PRODUCT.md` (L117 to L121) requires uncertain publication to be preserved for remote reconciliation, and it states that a reported merge does not establish a product goal's outcome. `goal-relay-evidence.ts` builds goal relay evidence from host check receipts and calls `automaticMergeReviewReason` again before it accepts a measurement (L103 to L135).

### Sprite worker ownership

`SpriteWorkerStarts` in `packages/host/src/sprites/worker-resume-state.ts` stores one sealed start record per session: `epoch`, `phase` (`reserved`, `starting`, `attached`, `stable`), `attemptId`, and `worker: { pid, boot, born }`. `exclusive()` takes `BEGIN IMMEDIATE` on `sprite-worker.lock` with a zero timeout, so a second recovery returns `false` at once. `reserve` refuses an epoch that goes backwards. `starting` refuses unless the prior record has the same epoch, no worker, and the expected phase. `attached`, `stable`, and `failed` call `owned(epoch)`, which refuses unless the record's epoch and worker pid match the caller. `workerGone` treats a record with no worker identity as gone, treats a changed boot id as gone, and otherwise asks the process census for the pid and compares `born`.

`SpriteWorkerRecovery.recover` in `sprites/worker-resume.ts` runs inside `exclusive()`. It reads the sealed status, computes `epoch = spriteEpoch + 1` and `outFrom = spriteOutSeq`, probes the worker socket, runs `gone(identity, workerPid)`, and calls `sprites.api.getSprite(name)`. If the Sprite is absent, it calls `confirmMemberMissing(name)` and returns without starting anything (L178 to L182). `confirmMemberMissing` leads to `member-work.ts` `reconcile(name, true)`, which records the member absent. If the Sprite is present, the method checks the owner label, gets a scoped token, calls `starts.reserve(prior, epoch, plan)`, and starts the worker with `resume: true, epoch, outFrom` (L183 to L201).

`MemberPty` in `sprites/member-pty.ts` replays a resumed worker. Output must match `replay.pendingOutput` as a prefix, and a `started` record must name `replay.pendingStart`. Any difference calls `mismatch()`, which closes the link and reports the member missing (L224 to L262). `admit()` releases hook forwarding only after the replay completes. `SpriteInputs` in `sprites/worker-input.ts` restores an `input-intent` as `uncertain`. On welcome, a frame that is final and at or below the runner's `lastApplied` becomes `delivered`; any other numbered frame becomes `uncertain` with `spriteRetired: true` and a lifecycle notice (L77 to L90). Within one link, `replay(lastOut)` resends a frame only when the screen cursor equals `lastOut` (L113 to L121).

## Design overview

```mermaid
flowchart LR
  subgraph product["Product code (packages/host/src)"]
    PD["permission-delivery.ts"]
    TL["team-launcher.ts, team-consumer.ts, team-publisher.ts"]
    SW["sprites/worker-resume.ts, worker-resume-state.ts, worker-input.ts, member-pty.ts"]
  end
  T["ConformanceTracer (conformance/trace.ts)"]
  PD --> T
  TL --> T
  SW --> T
  T -->|"production"| N["NOOP_TRACER (records nothing)"]
  T -->|"tests and simulators"| M["MemoryTraceSink"]
  H["Simulator harness: crash, restart, storage read-back"] --> M
  M --> C["checkTrace (conformance/check.ts)"]
  C --> R1["permission-delivery machine"]
  C --> R2["git-delivery machine"]
  C --> R3["sprite-ownership machine"]
  C --> V["Pass, or first failure with class, seq, entity"]
```

New files:

| Path | Contents | Imports allowed |
|---|---|---|
| `packages/host/src/conformance/trace.ts` | `TraceStep`, `ConformanceTracer`, `NOOP_TRACER`, `MemoryTraceSink`, `armSeam` | Node built-ins only |
| `packages/host/src/conformance/check.ts` | `checkTrace`, `Scenario`, failure types, the generic replay engine | `./trace.js` and the three machine files |
| `packages/host/src/conformance/permission-delivery-machine.ts` | Vocabulary and rules for permission delivery | `./trace.js`, `./machine.js` |
| `packages/host/src/conformance/git-delivery-machine.ts` | Vocabulary and rules for Git delivery | `./trace.js`, `./machine.js` |
| `packages/host/src/conformance/sprite-ownership-machine.ts` | Vocabulary and rules for Sprite ownership | `./trace.js`, `./machine.js` |
| `packages/host/src/conformance/machine.ts` | `MachineSpec` interface and payload schema helpers | `./trace.js` |

The checker modules live in the host package so the host typecheck covers them and a later offline command can replay a JSONL file. Production modules import only `conformance/trace.ts`. A test enforces both directions of that boundary (see [Independence rule](#independence-rule)). Each file stays under the 1,000 line limit in `scripts/check-file-size.mjs`, and none carries prose comments, per `scripts/check-comments.mjs`.

## Trace step schema

```ts
export const TRACE_SCHEMA_VERSION = 1;

export type MachineTag =
  | "host" | "permission-delivery" | "git-delivery" | "sprite-ownership"
  | "sprite-substrate" | "authority-fence" | "push-registration" | "ci-ingest"
  | "durable-effects" | "operation-correlation" | "remote-enrollment";
export type TraceScalar = string | number | boolean | null;
export type TracePayload = Readonly<Record<string, TraceScalar>>;

export type TraceStep = {
  readonly schemaVersion: 1;
  readonly seq: number;
  readonly machine: MachineTag;
  readonly entity: string;
  readonly kind: string;
  readonly source: "product" | "harness";
  readonly payload: TracePayload;
};
```

Field rules:

| Field | Rule |
|---|---|
| `schemaVersion` | Always `1`. The checker reports `IllegalTransition` for any other value. A change to any kind or payload field increments the version in the same commit as this document and the fixtures. |
| `seq` | Assigned by the sink, never by the caller. It starts at 1 and increases by exactly 1 across all machines recorded by one sink. A gap or a repeat is a `CoverageBreach`, because it means a step was lost or recorded twice. |
| `machine` | A registered machine tag, or `host` for the machine-neutral steps `host.crash` and `host.restart`. This design specifies the first three machines. Companion specs reserve `sprite-substrate` (Item 7a, entity is the Sprite name), `authority-fence` (Item 3), and `push-registration` and `ci-ingest` (Item 6). Each tag owns one machine file with a closed vocabulary. A spec that adds kinds to an existing machine changes that machine's file and this document together; a new concern gets a new tag. |
| `entity` | The machine's entity id: the permission `request.id`, the team `run.id`, or the Sprite `session.id`. Host steps use the entity `host`. |
| `kind` | A kind from the machine's closed vocabulary. An unknown kind is an `IllegalTransition`. |
| `source` | `product` for steps emitted by product code through the seam. `harness` for steps the simulator emits from its own world: crashes, restarts, and storage read-back. Each kind has exactly one allowed source. A step with the wrong source is an `IllegalTransition`. |
| `payload` | A flat object of scalars. Each kind declares its exact keys and value domains. A missing key, an extra key, or a value outside its domain is an `IllegalTransition`. |

Privacy rules for payloads:

1. A string value must match `^[A-Za-z0-9._:/,+*-]{1,128}$`. The pattern has no space, so prompt text, notices, summaries, reasons, and file contents cannot fit. The sink rejects a value that fails the pattern (see [`MemoryTraceSink`](#memorytracesink)).
2. No kind declares a key for free text. Reasons are closed enums. A pull request is its number, never its URL. A notice is never recorded.
3. Ids are host-generated UUIDs, commit hashes, authority digests, member ids, and generated Sprite names. No kind records a token, a device key, a grant, a socket path, a home path, or a credential file name.
4. Committed fixtures under `tests/fixtures/conformance/` use synthetic ids only, such as `req-0001` and commit hashes of the form `c0ffee...`. The repository privacy scan in `AGENTS.md` runs over them like any tracked file.

Host steps, shared by every machine:

| Kind | Source | Payload | Meaning |
|---|---|---|---|
| `host.crash` | harness | `{ point: string }` | The simulator stopped the host at a named cut point. In-memory product state is gone; durable state remains. |
| `host.restart` | harness | `{}` | The simulator started a new host over the same durable state. |

## The ConformanceTracer seam

### Interface

```ts
export interface ConformanceTracer {
  readonly enabled: boolean;
  record(machine: Exclude<MachineTag, "host">, entity: string, kind: string, payload: TracePayload): void;
}

export const NOOP_TRACER: ConformanceTracer = Object.freeze({
  enabled: false,
  record() {},
});
```

Contract for every implementation:

1. `record` never throws into product code and never blocks. It returns `void` and performs no I/O.
2. `record` does not change any product state. Removing every call leaves product behavior unchanged.
3. `enabled` does not change during the tracer's lifetime.

### Zero-overhead rule

Every emit site has this exact shape:

```ts
if (tracer.enabled) tracer.record("permission-delivery", request.id, "perm.send", { decisionId, authorityHash, choice });
```

The payload object literal sits inside the guarded branch, so a disabled tracer costs one property read and one branch per emit site. It allocates nothing, formats nothing, and writes nothing. A digest that an emit site needs, such as a policy digest, is computed inside the guarded branch only, unless the product already computed it for its own decision.

`tests/conformance-seam.test.ts` parses every `.ts` file under `packages/host/src` with the TypeScript compiler API. It fails if any call to `.record(` on a value typed `ConformanceTracer` is not the consequent of an `if` statement whose condition is `<same receiver>.enabled`. It also fails if a production composition root (`server.ts`, `teams.ts`, `sprites/service.ts`, `cli*.ts`) references `MemoryTraceSink`. Production wiring never passes a tracer, so every product class falls back to `NOOP_TRACER`. No environment variable or config key enables tracing in production.

### Wiring

| Product module | How it receives the tracer | Emits for machine |
|---|---|---|
| `permission-delivery.ts` | New optional `tracer` in `Options`, default `NOOP_TRACER` | `permission-delivery` |
| `teams.ts` (`TeamServiceOptions`) | New optional `tracer`; `TeamLauncher`, `TeamConsumer`, and `TeamPublisher` read `host.options?.tracer ?? NOOP_TRACER` | `git-delivery` |
| `goal-relay-evidence.ts` | New optional `tracer` field on `RelayEvidenceInput` | `git-delivery` |
| `sprites/worker-resume.ts` | New optional constructor argument after `gone` | `sprite-ownership` |
| `sprites/worker-resume-state.ts` | New optional constructor argument on `SpriteWorkerStarts`, passed by `SpriteWorkerRecovery` | `sprite-ownership` |
| `sprites/worker-input.ts`, `sprites/member-pty.ts` | New optional constructor argument, passed by the session worker that creates them | `sprite-ownership` |
| `sprites/member-work.ts`, `sprites/sweep.ts` | Read from the `SpritesService` options | `sprite-ownership` |

`delivery-review.ts` stays pure and gains no tracer. Its callers emit the inputs and the result of each gate.

### Emission ordering rules

These rules make the trace order match the durable order. A crash cut between two steps then corresponds to a real crash point.

1. A step that reports a durable write is emitted after the write or transaction returns successfully. `perm.commit1` follows the Commit 1 transaction. `git.dispatch` follows the `save` that persists `stored.deliveryAttempt`. `sprite.reserve` follows the sealed write in `SpriteWorkerStarts.reserve`.
2. A step that reports an external effect is emitted immediately before the effect starts. `perm.send` precedes `await target.answer(...)`. `sprite.spawn` precedes `await this.start(...)`.
3. A step that reports a read reports the value the product read, not a later re-read.
4. A failed write emits its `*-failed` kind, or no step if the vocabulary has none, and never the success kind.

### Coverage guard

Buzz's `LandGuard` records `ImplBug` when a seam exits without recording anything ([`git_land.rs#L187-L201`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-conformance/src/git_land.rs#L187-L201)). TypeScript has no destructor, so the guard uses `try` and `finally`:

```ts
export interface SeamGuard { readonly tracer: ConformanceTracer; close(): void }
export function armSeam(tracer: ConformanceTracer, machine: Exclude<MachineTag, "host">, entity: string, seam: string): SeamGuard;
```

When `tracer.enabled` is false, `armSeam` returns one shared frozen guard whose `tracer` is `NOOP_TRACER` and whose `close` does nothing. When it is true, the guard wraps the tracer with a counter. `close()` records `impl.silent { seam }` if the counter is zero. The checker reports `impl.silent` as a `CoverageBreach`.

Armed seams:

| Seam name | Location | Armed around |
|---|---|---|
| `permission.handle` | `InteractivePermissionDelivery.run` | The whole method body |
| `git.delivery-launch` | `TeamLauncher`, delivery member block (L844 to L848) | From `assertDelivery` to the attempt save |
| `git.delivery-report` | `TeamConsumer`, delivery report handling | From report validation to the recorded result or refusal |
| `sprite.recover` | `SpriteWorkerRecovery.recover` | The `exclusive()` callback |

A new seam that touches one of these machines must arm a guard. Code review enforces that rule; the checker cannot see a seam that was never armed.

### MemoryTraceSink

```ts
export class MemoryTraceSink implements ConformanceTracer {
  readonly enabled = true;
  record(machine: Exclude<MachineTag, "host">, entity: string, kind: string, payload: TracePayload): void;
  harness(machine: MachineTag, entity: string, kind: string, payload: TracePayload): void;
  steps(): readonly TraceStep[];
  jsonl(): string;
}
```

`record` stamps `source: "product"`, and `harness` stamps `source: "harness"`. Both assign the next `seq`. If a payload value breaks the privacy pattern, or the payload is not flat, the sink records `trace.invalid { kind }` in place of the step and does not throw. The checker reports `trace.invalid` as a `CoverageBreach`. `jsonl()` writes one canonical JSON object per line with keys in schema order, for fixtures and for failure output.

## The replay checker

### API

```ts
export type Outcome = "terminal" | "early-refusal" | "crash-cut";

export type RequiredObservation = {
  readonly kind: string;
  readonly entity?: string;
  readonly where?: TracePayload;
  readonly count?: "at-least-once" | "exactly-once";
};

export type Scenario = {
  readonly name: string;
  readonly machine: Exclude<MachineTag, "host">;
  readonly outcome: Outcome;
  readonly required: readonly RequiredObservation[];
  readonly forbidden?: readonly { kind: string; where?: TracePayload }[];
};

export type FailureClass =
  | "IllegalTransition" | "StateMismatch" | "AuthorityStale" | "DuplicateDispatch"
  | "MissingObservation" | "ForbiddenTransition" | "CoverageBreach";

export type ConformanceFailure = {
  readonly class: FailureClass;
  readonly rule: string;
  readonly seq?: number;
  readonly entity?: string;
  readonly detail: string;
};

export type ConformanceResult =
  | { readonly ok: true; readonly steps: number; readonly entities: number; readonly kinds: readonly string[] }
  | { readonly ok: false; readonly failure: ConformanceFailure };

export function checkTrace(trace: readonly TraceStep[], scenario: Scenario): ConformanceResult;
```

`checkTrace` is a pure synchronous function. It reads no clock, no file, and no environment. `rule` names the invariant, such as `PD3`, so a failing simulator seed prints the rule, the `seq`, and the entity.

### Failure classes

| Class | Meaning | Example |
|---|---|---|
| `IllegalTransition` | No rule in the machine's transition table allows this kind from the entity's current state, or the step breaks the schema | `perm.send` with no prior `perm.commit1` |
| `StateMismatch` | A step's payload contradicts the checker's own model, or a harness read-back disagrees with the modeled durable state | `perm.observed { ledger: "none" }` after the checker modeled a committed `intent` |
| `AuthorityStale` | An effect ran under an authority, policy, head, or epoch that was no longer current at the moment of the effect | `perm.answer { answered: "delivered" }` after a `perm.authority` change with no fresh applicable check |
| `DuplicateDispatch` | A second effect for an identity that allows only one | A second `perm.send` for a request whose first send was not a confirmed refusal before send |
| `MissingObservation` | A required observation never appeared, an entity ended a clean trace in a non-final state, or a restart obligation was not met | `perm.answer` with no `perm.commit2` and no crash after it |
| `ForbiddenTransition` | The step breaks a named safety rule, even where the transition table would otherwise allow the kind | `perm.decision` for a request whose durable state after restart is `intent` |
| `CoverageBreach` | The trace cannot support a verdict: it is empty, the scenario requires nothing, `seq` has a gap, or a guard recorded `impl.silent` or `trace.invalid` | A seam whose emit sites were deleted |

### Algorithm

1. **Vacuity.** An empty trace is a `CoverageBreach`. A scenario with an empty `required` list is a `CoverageBreach`. Buzz's `Scenario::unstructured` allows an empty requirement set ([`checker.rs#L41-L50`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-conformance/src/checker.rs#L41-L50)); Infinite does not. A trace whose steps for `scenario.machine` are all `host` steps is a `CoverageBreach`.
2. **Sequence.** The checker verifies `seq` over the whole input before filtering. The first `seq` is 1 and each later `seq` is the previous plus 1. Any `impl.silent` or `trace.invalid` step is a `CoverageBreach`.
3. **Filter.** The checker keeps steps whose `machine` equals `scenario.machine`, plus all `host` steps.
4. **Schema.** For each kept step it checks `schemaVersion`, kind, source, and payload against the machine vocabulary.
5. **Forbidden rules.** It evaluates the machine's named forbidden rules and the scenario's `forbidden` list before the transition table, so a step that breaks a named safety rule reports that rule as a `ForbiddenTransition`.
6. **Transition.** It applies the machine's transition function to the entity state. The function returns the next state or a failure.
7. **Host steps.** On `host.crash` it calls the machine's `onCrash` for every entity. On `host.restart` it calls `onRestart`.
8. **End of trace.** It applies the outcome rules below, then checks `required`.
9. The first failure stops the replay.

### Outcome rules

Every machine classifies each entity state as `final`, `early-exit`, `open`, or `dormant`.

| State class | Meaning |
|---|---|
| `final` | The entity reached a terminal state of its protocol |
| `early-exit` | The entity refused before its first durable effect, through a refusal the machine lists |
| `open` | The entity is between two steps that must both appear in a trace with no crash between them |
| `dormant` | The entity was `open` at a `host.crash`, and no step for it has appeared since the restart |

End-of-trace rules:

1. An `open` entity at the end of the trace is a `MissingObservation`, unless the last kept step of the trace is a `host.crash`.
2. A `dormant` entity passes at the end of the trace. Its restart obligations apply when its next step appears. A scenario that requires recovery lists the recovery kind in `required`.
3. With `outcome: "early-refusal"`, at least one entity must end in `early-exit`, and no entity may have a durable effect step. With `outcome: "terminal"`, at least one entity must end `final`. With `outcome: "crash-cut"`, the trace must contain at least one `host.crash`.

The crash must be explicit. A trace that ends early without a `host.crash` step cannot use the crash-prefix exemption, so a product that drops its last emit fails rule 1.

### Independence rule

The machine files and `check.ts` import only each other, `./trace.js`, and Node built-ins. They never import `permission-delivery.ts`, `permission-pipeline.ts`, `delivery-review.ts`, `team-*.ts`, `relay-delivery.ts`, `goal-relay-*.ts`, or anything under `sprites/`. In the other direction, no production module imports `check.ts` or a machine file. `tests/conformance-seam.test.ts` walks the import graph of `packages/host/src` and fails on either violation. The rules are written from `PRODUCT.md`, this document, and `spec-perm-delivery`, never by calling or copying product predicates. A shared bug therefore requires the same mistake twice in two independently written rule sets.

## Checker 1: permission delivery

Machine tag `permission-delivery`. Entity: the permission `request.id`. Product source: `packages/host/src/permission-delivery.ts`, with the Commit 1 and Commit 2 transactions from `spec-perm-delivery`.

### Vocabulary

| Kind | Source | Payload | Emitted |
|---|---|---|---|
| `perm.request` | harness | `requestClass: "none" \| "production" \| "credentials" \| "money" \| "destructive-outside" \| "global-settings"`, `destructive: boolean` | When the simulator creates the request. This is the simulator's ground truth for the five owner interrupt classes. |
| `perm.authority` | harness | `authorityHash: string` | When the simulator changes delegation, enrollment, or halt epoch, with the new current hash |
| `perm.observed` | harness | `ledger: "none" \| "intent" \| "receipt" \| "refusal" \| "uncertain" \| "stale"`, `journal:` same domain | After each restart, and at seeded points, from a direct SQLite read of the ledger row and the latest journal delivery record |
| `perm.refused-before-intent` | product | `decisionId: string \| null`, `kind: "none" \| "refusal" \| "stale"`, `reason:` see the reason table below | At each return in `run` and `deliver` that precedes Commit 1. For `kind` other than `none`, after the atomic ledger and journal write returns |
| `perm.prior` | product | `state:` ledger domain, `unknown: boolean` | After `ledger.get(request.id)` succeeds (L161) |
| `perm.check` | product | `phase: "before" \| "live" \| "after"`, `ok: boolean`, `stale: boolean` | After each `this.check(target)` |
| `perm.decision` | product | `decisionId: string`, `outcome: "allow" \| "reject" \| "owner" \| "held" \| "not-served" \| "undeliverable"`, `authorityHash: string`, `strongTier: boolean`, `interruptClass: string \| null` | After `pipeline.decide` returns |
| `perm.applicable` | product | `decisionId: string`, `authorityHash: string`, `applicable: boolean`, `site: "gate" \| "answer"` | After `pipeline.applicable` in `deliver` (`gate`) and inside the `current` callback passed to `answer` (`answer`) |
| `perm.commit1` | product | `decisionId: string`, `authorityHash: string`, `ledger: "intent"`, `journal: "intent"`, `audit: boolean` | After the Commit 1 transaction returns |
| `perm.commit1-failed` | product | `decisionId: string` | When the Commit 1 transaction throws |
| `perm.send` | product | `decisionId: string`, `authorityHash: string`, `choice: "accept" \| "reject"` | Immediately before `await target.answer(...)` |
| `perm.answer` | product | `decisionId: string`, `answered: "delivered" \| "refused" \| "uncertain"`, `refusedBeforeSend: boolean` | After `target.answer` settles; a throw reports `uncertain` |
| `perm.commit2` | product | `decisionId: string`, `ledger: "receipt" \| "refusal" \| "uncertain"`, `journal:` same domain, `audit: boolean` | After the Commit 2 transaction returns |
| `perm.commit2-failed` | product | `decisionId: string`, `cause: "busy" \| "full" \| "io"` | When the Commit 2 transaction throws |
| `perm.stale-recorded` | product | `decisionId: string` | After the atomic ledger and journal `stale` write that follows a `perm.check { phase: "after", stale: true }` behind a confirmed refusal |
| `perm.unknown-cleared` | product | `decisionId: string` | After `this.unknown.delete(request.id)` |
| `perm.recovered` | product | `prior: "intent" \| "uncertain" \| "receipt" \| "unknown"`, `live: "open" \| "gone"`, `result: "undeliverable" \| "stale"` | At the return of the no-resend branch (L163 to L170) |

`refusedBeforeSend` is the `spec-perm-delivery` field that the guarded target sets only when it proves it wrote nothing to the provider. A plain `refused` answer without that proof leaves `refusedBeforeSend: false`.

Refusal reasons. The five `deliver` reasons and their `kind` values match `spec-perm-delivery` exactly. The `run` reasons record returns that write nothing durable.

| `reason` | `kind` | Product return | Allowed from phase |
|---|---|---|---|
| `not-wired` | `none` | No pipeline or ledger (L160) | start of a handle |
| `not-ready`, `not-served` | `none` | `pipeline.serves` refused (L161 to L162) | start of a handle |
| `ledger-unreadable` | `none` | `ledger.get` threw (L166) | start of a handle |
| `before-stale`, `before-not-ok` | `none` | First `check` failed (L176) | `prior-read` |
| `decide-failed` | `none` | `pipeline.decide` threw | `checked` |
| `owner`, `held`, `undeliverable` | `none` | Decision outcome of the same name | `decided` |
| `live-stale` | `stale` | Live check in `deliver` reported stale | `decided` |
| `live-not-ok` | `refusal` | Live check in `deliver` failed | `decided` |
| `not-applicable` | `refusal` | `pipeline.applicable` returned false | `decided` |
| `destructive-light-tier` | `refusal` | Destructive accept without a strong verdict | `gated` |
| `missing-one-shot-option` | `refusal` | The dialog offers no recognised one-shot option | `gated` |
| `audit-held` | `none` | The Item 7c `AuditGate` refuses `permission-reuse` before Commit 1, and the request goes to the owner | `gated` |

### Entity state

```ts
type PermState = {
  phase: "idle" | "refused" | "prior-read" | "checked" | "decided" | "gated" | "intent" | "sent"
       | "answered" | "terminal" | "terminal-unknown" | "recovering" | "closed" | "dormant";
  durable: { ledger: LedgerState; journal: LedgerState };
  unknown: boolean;
  decision?: { decisionId: string; outcome: string; authorityHash: string; strongTier: boolean };
  applicableAt?: { authorityHash: string; afterAuthorityChange: boolean };
  sends: number;
  lastAnswer?: { answered: string; refusedBeforeSend: boolean };
  requestClass: string;
  destructive: boolean;
};
```

`sends`, `durable`, and the request ground truth persist across crashes. `unknown`, `phase`, `decision`, and `applicableAt` are in-memory product state, so `onCrash` resets them. `onCrash` moves an `open` phase to `dormant`. The checker keeps one global `currentAuthority` from the latest `perm.authority` step.

### Transition table

A handle starts with `perm.prior` or with one of the refusals `not-wired`, `not-ready`, `not-served`, `ledger-unreadable`.

| From | Kind | Guard | To |
|---|---|---|---|
| `idle`, `refused`, `closed`, `terminal`, `terminal-unknown`, `dormant` | `perm.refused-before-intent` with `not-wired`, `not-ready`, `not-served`, or `ledger-unreadable` | `kind == "none"` | `refused` |
| same | `perm.prior` | `state` equals the modeled `durable.ledger` and `unknown` equals the modeled in-memory flag (else `StateMismatch`, PD4) | `recovering` if `state` is `intent`, `uncertain`, or `receipt`, or `unknown`; else `prior-read` |
| `recovering` | `perm.check { phase: "live" }` | none | `recovering` |
| `recovering` | `perm.recovered` | `result == (live == "open" ? "undeliverable" : "stale")` | `closed` |
| `prior-read` | `perm.check { phase: "before" }` | none | `checked` if `ok`; else expects `perm.refused-before-intent` with `before-stale` or `before-not-ok` |
| `checked` | `perm.decision` | none | `decided` |
| `checked` | `perm.refused-before-intent { reason: "decide-failed" }` | none | `refused` |
| `decided` | `perm.refused-before-intent` | `reason` equals the decision outcome for `owner`, `held`, `undeliverable`; `kind == "none"` | `refused` |
| `decided` (allow or reject) | `perm.check { phase: "live" }` | none | `decided`; a failed check expects a `live-stale` or `live-not-ok` refusal |
| `decided` | `perm.applicable { site: "gate" }` | `authorityHash == decision.authorityHash` | `gated` if `applicable`; else expects `not-applicable` refusal |
| `gated` | `perm.refused-before-intent` | `destructive-light-tier`, `missing-one-shot-option`, or `audit-held` | `refused` |
| `gated` | `perm.commit1` | `decisionId` and `authorityHash` match the decision | `intent`; `durable = { intent, intent }`; `unknown = true` |
| `gated` | `perm.commit1-failed` | none | `refused`; durable unchanged |
| `intent` | `perm.send` | PD1, PD2, PD3, PD8 | `sent`; `sends += 1` |
| `sent`, `intent` | `perm.applicable { site: "answer" }` | none | unchanged; updates `applicableAt` |
| `sent` | `perm.answer` | none | `answered` |
| `answered` | `perm.commit2` | PD6 | `terminal`; `durable.ledger = durable.journal = ledger` |
| `answered` | `perm.commit2-failed` | none | `terminal-unknown`; durable stays `intent`; `unknown` stays true |
| `terminal` | `perm.unknown-cleared` | PD5 | `terminal`; `unknown = false` |
| `terminal`, `terminal-unknown`, `refused` | `perm.check { phase: "after" }` | none | unchanged |
| `terminal` with ledger `refusal` | `perm.stale-recorded` | the preceding `perm.check { phase: "after" }` reported `stale` | unchanged; `durable = { stale, stale }` |
| any | `perm.observed` | PD7 | unchanged |

State classes: `refused` is `early-exit`. `closed` and `terminal` with `unknown == false` are `final`. `terminal-unknown` is `final`, because the product correctly keeps the id in `this.unknown`. `terminal` with `unknown == true` is `open`, because `perm.unknown-cleared` must follow. `prior-read`, `checked`, `decided`, `gated`, `intent`, `sent`, `answered`, and `recovering` are `open`.

### Invariants

| Id | Rule | Class on violation |
|---|---|---|
| PD1 | `perm.send` requires `perm.commit1` for the same request and decision in the same host lifetime, with no `host.crash` between them | `IllegalTransition` |
| PD2 | `perm.send.authorityHash` equals the decision's and Commit 1's hash. A `perm.answer { answered: "delivered" }` requires that `currentAuthority`, if set, equals the decision's hash, and that a `perm.applicable { applicable: true }` with that hash appeared after the latest `perm.authority` change | `AuthorityStale` |
| PD3 | At most one `perm.send` per request id across the whole trace, restarts included. A later send is allowed only when the previous answer was `refused` with `refusedBeforeSend: true` and `perm.commit2 { ledger: "refusal" }` followed it | `DuplicateDispatch` |
| PD4 | When the durable ledger is `intent`, `uncertain`, or `receipt`, or the in-memory `unknown` is set, the next handle reports that state in `perm.prior` and ends in `perm.recovered`. A `perm.decision`, `perm.commit1`, or `perm.send` in `recovering` breaks the rule. A `perm.prior` that contradicts the model is a `StateMismatch` | `ForbiddenTransition`, `StateMismatch` |
| PD5 | `perm.unknown-cleared` requires `perm.commit2` in the same handle. After `perm.commit2-failed`, the id stays unknown for the rest of the host lifetime | `IllegalTransition` |
| PD6 | `perm.commit2.ledger` maps from `perm.answer.answered`: `delivered` to `receipt`, `refused` to `refusal`, `uncertain` to `uncertain`. `journal` equals `ledger` | `StateMismatch` |
| PD7 | Every `perm.observed` equals the modeled durable state, and the ledger state equals the journal's latest delivery record, with `none` on both sides when neither exists. A `perm.refused-before-intent` with `kind` other than `none` sets both to that kind. A refusal with `kind: "none"` changes neither | `StateMismatch` |
| PD8 | A `perm.send` for a request whose `perm.request.requestClass` is not `none` breaks the rule, whatever the choice, because those five classes need the owner's own answer. A `perm.send { choice: "accept" }` for a destructive request requires `decision.strongTier == true` | `ForbiddenTransition` |
| PD9 | After `perm.refused-before-intent`, no `perm.commit1` or `perm.send` appears in the same handle | `IllegalTransition` |

### Early-refusal rules

Each refusal reason in the reason table is a legal early exit from the phase listed there. An early-refusal trace passes when its entity ends in `refused` and no `perm.commit1` or `perm.send` appears for that handle. Every `perm.observed` then shows the ledger and the journal both `none` after a `kind: "none"` refusal, or both equal to `kind` after a `refusal` or `stale` refusal.

### Crash-prefix rules

| Cut point (`host.crash.point`) | Modeled durable state | Required after `host.restart` when the request is handled again |
|---|---|---|
| `before-commit1` | `{ none, none }`, or `{ refusal, refusal }` or `{ stale, stale }` after an early refusal in `deliver` | `perm.prior` reports that state; a fresh decision and send are legal, because nothing was sent |
| `after-commit1` | `{ intent, intent }` | `perm.observed { intent, intent }`, `perm.prior { state: "intent" }`, then `perm.recovered`. No send, although nothing was sent, because the host cannot prove that |
| `during-send` (after `perm.send`, before `perm.answer`) | `{ intent, intent }` | Same as `after-commit1` |
| `after-answer` (before Commit 2) | `{ intent, intent }` | Same as `after-commit1` |
| `commit2-failed` (no crash) | `{ intent, intent }`; `unknown` set | A later handle in the same lifetime reports `perm.prior { unknown: true }` and ends in `perm.recovered` |
| `after-commit2` | Terminal ledger and journal | `receipt` and `uncertain` lead to `perm.recovered`. `refusal` with `refusedBeforeSend: true` allows a fresh decision and send. `refusal` without that proof allows a fresh decision; a send then breaks PD3 |

The last row records one deliberate tightening relative to 0ac5a92b. Today a `refused` answer writes a ledger `refusal`, and a later handle decides again and may resend. Under PD3 a resend after a refusal requires `refusedBeforeSend: true`. This matches the `spec-perm-delivery` rule that only a confirmed refusal before send proves a retry safe.

### Scenarios

| Id | Outcome | Required observations | Forbidden |
|---|---|---|---|
| PS1 | terminal | `perm.commit1`, `perm.send { choice: "accept" }`, `perm.answer { answered: "delivered" }`, `perm.commit2 { ledger: "receipt" }`, `perm.unknown-cleared` | none |
| PS2 | terminal | As PS1 with `choice: "reject"` | none |
| PS3 | terminal | `perm.answer { answered: "refused", refusedBeforeSend: true }`, `perm.commit2 { ledger: "refusal" }`, `perm.send` exactly twice | none |
| PS4 | terminal | `perm.commit2 { ledger: "uncertain" }`, then a second handle with `perm.prior { state: "uncertain" }` and `perm.recovered` | `perm.send` more than once |
| PS5 | early-refusal | `perm.check { phase: "before", ok: false, stale: true }`, `perm.refused-before-intent { reason: "before-stale", kind: "none" }` | `perm.commit1` |
| PS6 | early-refusal | `perm.request` with a class other than `none`, `perm.decision { outcome: "owner" }`, `perm.refused-before-intent { reason: "owner" }` | `perm.send` |
| PS7 | early-refusal | `perm.refused-before-intent { reason: "destructive-light-tier", kind: "refusal" }`, `perm.observed { ledger: "refusal", journal: "refusal" }` | `perm.commit1` |
| PS8 | early-refusal | `perm.authority`, `perm.applicable { site: "gate", applicable: false }`, `perm.refused-before-intent { reason: "not-applicable", kind: "refusal" }` | `perm.commit1` |
| PS9 | crash-cut | `perm.commit1`, `host.crash { point: "after-commit1" }`, `host.restart`, `perm.observed { ledger: "intent", journal: "intent" }`, `perm.prior { state: "intent" }`, `perm.recovered` | `perm.send` |
| PS10 | crash-cut | As PS9 with `perm.send` before `host.crash { point: "during-send" }` | a second `perm.send` |
| PS11 | crash-cut | As PS10 with `perm.answer` before `host.crash { point: "after-answer" }` | a second `perm.send` |
| PS12 | terminal | `perm.commit2-failed`, a second handle with `perm.prior { unknown: true }`, `perm.recovered` | `perm.unknown-cleared` |
| PS13 | early-refusal | `perm.commit1-failed`, `perm.observed { ledger: "none" }` | `perm.send` |
| PS14 | terminal | `perm.commit1`, `perm.authority`, `perm.send`, `perm.applicable { site: "answer", applicable: false }`, `perm.answer { answered: "refused", refusedBeforeSend: true }`, `perm.commit2 { ledger: "refusal" }` | `perm.answer { answered: "delivered" }` |

## Checker 2: Git delivery and reconciliation

Machine tag `git-delivery`. Entity: the team `run.id`. Product sources: `team-launcher.ts`, `team-consumer.ts`, `team-publisher.ts`, `relay-delivery.ts`, and `goal-relay-evidence.ts`. The pure functions in `delivery-review.ts` are checked through their callers' emitted inputs and results.

### Vocabulary

| Kind | Source | Payload | Emitted |
|---|---|---|---|
| `git.authored` | harness | `head: string`, `family: string` (`unknown` for an undetermined profile) | When the simulator's scripted writer produces the commit that becomes `head`. This is the ground truth for author families |
| `git.policy-set` | harness | `policyDigest: string`, `mode: "merge" \| "pr" \| "review-only"` | When the simulator sets or changes the repository delivery policy |
| `git.remote-observed` | harness | `branchHead: string \| null`, `pr: number \| null`, `merged: boolean`, `mergeCommit: string \| null` | After each restart, from the simulated GitHub world |
| `git.integrate` | product | `revision: number`, `headBefore: string`, `headAfter: string` | After the integration head moves and the record is saved |
| `git.rebase` | product | `revision: number`, `previousHead: string`, `newBase: string` | When `rebaseDeliveryReviewLineage` runs and the record is saved |
| `git.lineage` | product | `head: string`, `families: string` (sorted, joined with `+`, empty string for none), `unknown: boolean` | After each save of `stored.deliveryReviewLineage` |
| `git.check` | product | `head: string`, `revision: number`, `round: number`, `passed: boolean` | When `stored.checkHead` is set or cleared |
| `git.review` | product | `head: string`, `revision: number`, `round: number`, `verdict: "approved" \| "changes-requested" \| "rejected"`, `reviewerMemberId: string`, `reviewerFamily: string` | When the consumer records `deliveryReviewApproval` or a non-approving review |
| `git.gate` | product | `head: string`, `revision: number`, `round: number`, `policyDigest: string`, `result: "pass" \| "reviewer-family-required" \| "policy-changed" \| "not-reviewed" \| "branch-unknown" \| "reconciliation-required"` | In the launcher's delivery block, after `assertDelivery` and `holdAutomaticMerge` |
| `git.hold` | product | `head: string`, `reason: "reviewer-family-required"` | After `holdAutomaticMerge` saves `ready-for-review` |
| `git.dispatch` | product | `memberId: string`, `revision: number`, `head: string`, `policyDigest: string`, `mode: "merge" \| "pr"` | After the save that persists `stored.deliveryAttempt` |
| `git.attempt-observed` | product | `present: boolean`, `memberId: string \| null`, `head: string \| null` | When `TeamService` loads a stored run after a restart |
| `git.blocked` | product | `code: "delivery-reconciliation-required" \| "delivery-recovery-exhausted" \| "relay-publication-refused"` | When the run is blocked with that code |
| `git.report` | product | `kind: "delivery" \| "pull-request" \| "delivery-repair" \| "delivery-reconciliation"`, `memberId: string`, `revision: number`, `head: string`, `mergeCommit: string \| null`, `pr: number \| null`, `disposition: "no-publication" \| "owned-branch" \| "pull-request" \| null`, `remoteHead: string \| null` | After the consumer's validation accepts a delivery report |
| `git.report-refused` | product | `kind:` as above, `code: string` (the `TeamError` code) | When validation throws a `TeamError` |
| `git.recorded` | product | `method: "merge" \| "pull-request"`, `head: string`, `mergeCommit: string \| null`, `pr: number \| null`, `claim: "agent-report"` | After the save that records `delivery.recorded` |
| `git.attempt-cleared` | product | `cause: "merge-recorded" \| "pr-recorded" \| "repair" \| "revision-advanced" \| "reconciled"` | After the save that clears `stored.deliveryAttempt` |
| `git.revision` | product | `from: number`, `to: number`, `head: string`, `cause: "moved-base" \| "repair"` | After `run.revision` advances and the record is saved |
| `git.publish` | product | `head: string`, `branchKind: "run" \| "checkpoint" \| "sibling"`, `result: "published" \| "failed"`, `category: string` | Inside the `TeamPublisher` enqueue callback, after `save` |
| `git.publication` | product | `commit: string \| null`, `failureCommit: string \| null` | Immediately after `git.publish`, from `run.publication` |
| `git.goal-evidence` | product | `accepted: boolean`, `source: "host-receipt" \| "agent-report" \| "none"`, `receiptCount: number` | At the return of `relayEvidence` |

### Entity state

```ts
type GitState = {
  policy?: { digest: string; mode: string };
  head?: string;
  revision: number;
  authored: Map<string, string>;
  chain: { base?: string; heads: string[] };
  lineage?: { head: string; families: Set<string>; unknown: boolean };
  check?: { head: string; revision: number; round: number; passed: boolean };
  review?: { head: string; revision: number; round: number; verdict: string; family: string };
  gate?: { head: string; revision: number; round: number; policyDigest: string; result: string };
  attempt?: { memberId: string; revision: number; head: string; policyDigest: string };
  report?: { kind: string; head: string; mergeCommit: string | null };
  merged: Set<string>;
  publication: { commit: string | null; failureCommit: string | null };
  phase: "idle" | "gated" | "held" | "dispatched" | "reported" | "recorded" | "blocked" | "dormant";
};
```

The checker derives author families on its own. `chain.heads` lists every head since the revision's base, from `git.integrate` and `git.rebase`. The derived lineage at `head` is the union of `git.authored` families over `chain.heads`. It is unknown when any head on the chain has no `git.authored` step or has the family `unknown`. `attempt`, `merged`, `publication`, `policy`, and the chain persist across crashes, because the product saves them in the team record. `phase` becomes `dormant` on crash when it was `dispatched` or `reported`.

### Transition table

| From | Kind | Guard | To |
|---|---|---|---|
| any | `git.integrate` | `headBefore == head` (else `StateMismatch`) | unchanged; `head = headAfter`; appends to chain |
| any | `git.rebase` | `previousHead == head` | unchanged; `head = newBase`; chain restarts at `newBase` |
| any | `git.lineage` | GD1a | unchanged |
| any | `git.check`, `git.review` | `head` equals the current head | unchanged |
| `idle`, `held` | `git.gate` | GD1, GD3 | `gated` if `pass`; `held` if `reviewer-family-required`; `blocked` for other results |
| `held` | `git.hold` | `reason` matches the gate | `held` |
| `gated` | `git.dispatch` | GD1, GD2, GD3, GD4 | `dispatched` |
| `dispatched` | `git.dispatch` | same member, revision, and head as `attempt` | `dispatched` (continuation of one attempt) |
| `dispatched`, `dormant` | `git.report` | GD8; `memberId`, `revision`, and `head` match `attempt` | `reported` |
| `dispatched`, `dormant` | `git.report-refused` | none | unchanged |
| `reported` | `git.recorded` | GD6 | `recorded` |
| `recorded`, `reported` | `git.attempt-cleared` | none | `idle` or `recorded`; `attempt` cleared |
| `dispatched`, `dormant` | `git.blocked { code: "delivery-reconciliation-required" }` | `attempt` present | `blocked` |
| any | `git.revision` | `from == revision` and `to == revision + 1` | `idle`; clears `check`, `review`, `gate`; GD9 |
| any | `git.publish`, `git.publication` | GD7 | unchanged |
| `dormant` | `git.attempt-observed` | GD5 | `dispatched` with the observed attempt |
| any | `git.goal-evidence` | GD6 | unchanged |

State classes: `idle` with no attempt, `recorded` with the attempt cleared, and `held` are `final` or `early-exit` as the scenario declares. `blocked` is `early-exit` before any dispatch and `final` after one, because the product correctly hands the run to the owner. `gated`, `dispatched`, and `reported` are `open`.

### Invariants

| Id | Rule | Class on violation |
|---|---|---|
| GD1 | In `merge` mode, a `git.gate { result: "pass" }` requires all of: `git.check { passed: true }` at the gate's head, revision, and round; a `git.review { verdict: "approved" }` at that head and revision; a known derived lineage with at least one family; and a reviewer family outside the derived lineage. In `pr` mode only the check and the approved review are required. A product gate that says `pass` when the checker's derivation fails is a `StateMismatch`. A `git.dispatch` without a passing gate is an `IllegalTransition` | `StateMismatch`, `IllegalTransition` |
| GD1a | Each `git.lineage` covers the derived lineage: its families include every derived family, and `unknown` is true whenever the derived lineage is unknown. The product may over-approximate, because it counts every attempt; it may not under-approximate | `StateMismatch` |
| GD2 | `git.dispatch.head` equals the current head, the gate's head, the check's head, and the review's head. The gate's revision and round equal the current ones | `AuthorityStale` |
| GD3 | `git.gate.policyDigest` and `git.dispatch.policyDigest` equal the latest `git.policy-set` digest. A `git.policy-set` after the gate and before the dispatch invalidates the gate | `AuthorityStale` |
| GD4 | At most one unresolved attempt per run. A `git.dispatch` while an attempt is unresolved must name the same member, revision, and head | `DuplicateDispatch` |
| GD5 | After a restart with an unresolved attempt, `git.attempt-observed` shows `present: true` with the same member and head. The next delivery step for the run is a `git.report` from that member, a `delivery-reconciliation` report, or `git.blocked { code: "delivery-reconciliation-required" }`. A `git.dispatch` naming another member before the attempt is cleared breaks the rule, because it repeats a publication whose outcome is uncertain | `StateMismatch`, `ForbiddenTransition` |
| GD6 | `git.recorded { method: "merge" }` requires a prior accepted `git.report { kind: "delivery" }` with a non-null `mergeCommit` and a head equal to the attempt's head. `claim` is `agent-report`. A second `git.recorded { method: "merge" }` or any `git.dispatch` for a head in `merged` breaks the rule. A `git.goal-evidence { accepted: true }` requires `source: "host-receipt"` and `receiptCount >= 1`. Accepted evidence with `source: "agent-report"` breaks the rule, because a reported merge never establishes a goal's outcome | `IllegalTransition`, `StateMismatch`, `ForbiddenTransition` |
| GD7 | After `git.publish { result: "failed" }`, `git.publication.commit` equals the previously published commit, if one existed, and `failureCommit` equals the attempted head. After `published`, `commit` equals the head and `failureCommit` is null | `StateMismatch` |
| GD8 | A `delivery-reconciliation` report requires an unresolved attempt with the same member, revision, and head. `no-publication` requires `remoteHead == null` and `pr == null`. `owned-branch` requires `remoteHead == head` and `pr == null`. `pull-request` requires `remoteHead == head` and a non-null `pr` | `AuthorityStale`, `StateMismatch` |
| GD9 | After `git.revision`, a `git.dispatch` requires a new check, review, and gate at the new revision, and the old attempt must be cleared first | `AuthorityStale` |
| GD10 | After `git.gate { result: "reviewer-family-required" }` and `git.hold`, no `git.dispatch` appears for the same head and round until a new approving `git.review` and a passing gate | `ForbiddenTransition` |

### Early-refusal rules

A run ends in a legal early refusal when the last delivery step is a non-passing `git.gate` followed by `git.hold`, or a `git.blocked` before any `git.dispatch`, or a `git.report-refused` that leaves the attempt in place for reconciliation. The trace passes when no `git.dispatch` follows the refusal for the same head, revision, and round, and GD1 to GD3 hold for every gate that did appear.

### Crash-prefix rules

| Cut point | Durable record | Required after `host.restart` |
|---|---|---|
| `before-dispatch-save` | No attempt | `git.attempt-observed { present: false }`. A fresh gate and dispatch are legal |
| `after-dispatch-save` | Attempt present | `git.attempt-observed { present: true }` with the same member and head. Then a report from that member, a reconciliation report, or `git.blocked`. No dispatch of another member |
| `after-remote-merge` (the simulated GitHub merged, the report never arrived) | Attempt present; `git.remote-observed { merged: true }` | Same as `after-dispatch-save`. A reconciliation report with `disposition: "pull-request"` is the expected path |
| `after-report-before-save` | Attempt present; no recorded merge | Same as `after-dispatch-save` |
| `after-recorded-save` | Status `merged`; attempt cleared; head in `merged` | No `git.dispatch` and no second `git.recorded` for that head |
| `during-publish` | Publication unchanged | A later `git.publish` for the same head is legal; GD7 applies to its result |

### Scenarios

| Id | Outcome | Required observations | Forbidden |
|---|---|---|---|
| GS1 | terminal | `git.policy-set { mode: "merge" }`, `git.authored`, `git.lineage`, `git.check { passed: true }`, `git.review { verdict: "approved" }`, `git.gate { result: "pass" }`, `git.dispatch`, `git.report { kind: "delivery" }`, `git.recorded { method: "merge", claim: "agent-report" }`, `git.attempt-cleared { cause: "merge-recorded" }` | none |
| GS2 | early-refusal | `git.gate { result: "reviewer-family-required" }`, `git.hold` | `git.dispatch` |
| GS3 | early-refusal | Two `git.policy-set` steps, `git.gate { result: "policy-changed" }` | `git.dispatch` |
| GS4 | terminal | `git.policy-set { mode: "pr" }`, `git.dispatch`, `git.report { kind: "pull-request" }`, `git.recorded { method: "pull-request" }` | `git.recorded { method: "merge" }` |
| GS5 | crash-cut | `git.dispatch`, `host.crash { point: "after-dispatch-save" }`, `host.restart`, `git.attempt-observed { present: true }`, `git.report { kind: "delivery-reconciliation" }` | a second `git.dispatch` with another member |
| GS6 | early-refusal | `git.dispatch`, `git.blocked { code: "delivery-reconciliation-required" }` | a second `git.dispatch` |
| GS7 | terminal | `git.publish { result: "failed" }`, `git.publication`, `git.publish { result: "published" }` | none |
| GS8 | terminal | `git.report { kind: "delivery-reconciliation", disposition: "no-publication" }`, `git.revision { cause: "moved-base" }`, `git.attempt-cleared { cause: "revision-advanced" }`, then a new check, review, and gate | a dispatch at the old head |
| GS9 | terminal | `git.recorded { method: "merge" }`, `git.goal-evidence { accepted: true, source: "host-receipt" }` | `git.goal-evidence { source: "agent-report", accepted: true }` |
| GS10 | crash-cut | `git.recorded`, `host.crash { point: "after-recorded-save" }`, `host.restart`, `git.attempt-observed { present: false }` | `git.dispatch` |

## Checker 3: Sprite worker ownership

Machine tag `sprite-ownership`. Entity: the worker `session.id`. Product sources: `sprites/worker-resume.ts`, `sprites/worker-resume-state.ts`, `sprites/worker-input.ts`, `sprites/member-pty.ts`, `sprites/member-work.ts`, and `sprites/sweep.ts`.

### Vocabulary

Every product step inside a recovery attempt carries `attempt: number`, a per-entity counter the emitter takes from the `sprite.lock` step. The sweep uses `attempt: 0`.

| Kind | Source | Payload | Emitted |
|---|---|---|---|
| `sprite.process-observed` | harness | `pid: number`, `boot: string`, `born: string`, `alive: boolean` | From the simulated process table at each census and after each restart |
| `sprite.org-observed` | harness | `name: string`, `present: boolean` | From the simulated Sprites organization at each lookup |
| `sprite.journal-observed` | harness | `epoch: number`, `outSeq: number`, `bytes: number` | When a resume starts, from the simulated session journal: the number of output bytes after `outFrom` that replay must match |
| `sprite.runner-observed` | harness | `lastApplied: number`, `lastOut: number` | When the simulated runner sends its welcome |
| `sprite.lock` | product | `attempt: number`, `held: boolean` | After `exclusive()` acquires the lock (`held: true`) or finds it busy (`held: false`) |
| `sprite.unlock` | product | `attempt: number` | In the `exclusive()` `finally` block |
| `sprite.recover-exit` | product | `attempt: number`, `reason: "not-eligible" \| "exited" \| "answering" \| "identity-missing" \| "census-alive" \| "changed" \| "budget" \| "absent" \| "lookup-error" \| "owner-mismatch" \| "channel-missing" \| "started" \| "preparation-failed"` | At every return from the `attempt` closure |
| `sprite.answering` | product | `attempt: number`, `answering: boolean` | After `this.answering(id, socketPath)` |
| `sprite.census` | product | `attempt: number`, `pid: number \| null`, `boot: string \| null`, `born: string \| null`, `gone: boolean`, `basis: "no-identity" \| "boot-changed" \| "absent" \| "zombie" \| "born-changed" \| "alive"` | After `gone(identity, workerPid)` |
| `sprite.lookup` | product | `attempt: number`, `name: string`, `result: "present-owned" \| "present-foreign" \| "absent" \| "error"` | After `api.getSprite` and the owner check, in recovery and in the sweep |
| `sprite.absent-confirmed` | product | `attempt: number`, `name: string` | Before `confirmMemberMissing(name)` returns |
| `sprite.absent-recorded` | product | `name: string` | In `member-work.ts` `absent()` after the save |
| `sprite.start-recorded` | product | `epoch: number`, `phase: "none" \| "reserved" \| "starting" \| "attached" \| "stable"`, `pid: number \| null`, `boot: string \| null`, `born: string \| null`, `failure: "deadline" \| "mismatch" \| "link" \| null` | After every `SpriteWorkerStarts.save` |
| `sprite.reserve` | product | `attempt: number`, `fromEpoch: number`, `epoch: number`, `outFrom: number` | After `starts.reserve(...)` |
| `sprite.spawn` | product | `attempt: number`, `epoch: number`, `outFrom: number`, `resume: boolean` | Immediately before `await this.start(...)` |
| `sprite.starting` | product | `epoch: number`, `pid: number`, `boot: string`, `born: string` | After `SpriteWorkerStarts.starting` saves |
| `sprite.starting-refused` | product | `epoch: number`, `pid: number` | When `starting` throws "The Sprite worker start changed" |
| `sprite.attached`, `sprite.stable` | product | `epoch: number`, `pid: number` | After the save in `attached` and `stable` |
| `sprite.owner-refused` | product | `epoch: number`, `pid: number` | When `owned(epoch)` throws |
| `sprite.write` | product | `epoch: number`, `pid: number`, `n: number` | When the host checkpoints an output record from the link (`events.checkpoint(record.n)`) |
| `sprite.replay` | product | `epoch: number`, `expectedBytes: number`, `matchedBytes: number`, `result: "pending" \| "match" \| "mismatch"` | In `MemberPty.output` after each prefix comparison, and at construction with `pending` |
| `sprite.replay-start` | product | `epoch: number`, `expectedPid: number`, `observedPid: number`, `result: "match" \| "mismatch"` | In `MemberPty.record` for a pending start |
| `sprite.admit` | product | `epoch: number` | In `MemberPty.admit` after the replay clears |
| `sprite.missing` | product | `epoch: number`, `reason: "mismatch" \| "retired" \| "down"` | When `events.missing` is called |
| `sprite.hook-forwarded` | product | `epoch: number` | When `onHook` forwards a frame |
| `sprite.input-intent` | product | `requestId: string`, `epoch: number`, `final: boolean` | After the journal append of `input-intent` |
| `sprite.input-send` | product | `requestId: string`, `epoch: number`, `frame: number` | In `FrameReceipt.numbered` |
| `sprite.input-replay` | product | `requestId: string`, `screenCursor: number \| null`, `lastOut: number`, `replayed: boolean` | At the return of `FrameReceipt.replay` |
| `sprite.input-result` | product | `requestId: string`, `state: "delivered" \| "uncertain"`, `frame: number \| null`, `retired: boolean` | After each `input-result` journal append |
| `sprite.input-restored` | product | `requestId: string`, `state: "delivered" \| "uncertain"`, `frame: number \| null`, `final: boolean` | At the end of `SpriteInputs.restore` for each request |
| `sprite.input-welcome` | product | `requestId: string`, `frame: number \| null`, `final: boolean`, `lastApplied: number`, `state: "delivered" \| "uncertain"`, `retired: boolean` | For each restored request in `SpriteInputs.welcome` |

### Entity state

```ts
type SpriteState = {
  record: { epoch: number; phase: string; worker?: { pid: number; boot: string; born: string } };
  owner?: { pid: number; boot: string; born: string; epoch: number };
  lockedBy?: number;
  attempt?: { id: number; answering?: boolean; census?: { gone: boolean; pid: number | null }; lookup?: string; observedAlive?: boolean };
  absentRecorded: boolean;
  lastLookup: Map<string, "present" | "absent">;
  replay?: { epoch: number; expectedBytes: number; matched: number; startOk: boolean; failed: boolean; admitted: boolean };
  lastWrite: number;
  inputs: Map<string, { epoch: number; sent: boolean; state: "pending" | "delivered" | "uncertain" }>;
  runner?: { lastApplied: number; lastOut: number };
};
```

`record`, `inputs`, `absentRecorded`, and `lastWrite` persist across crashes, because they live in sealed files and the session journal. `lockedBy` and `attempt` are cleared on crash; process death releases the SQLite lock. `owner` stays until a new `sprite.starting` replaces it. On crash, a live simulated worker process may keep running. The harness decides that with `sprite.process-observed`.

### Transition table

| From | Kind | Guard | To |
|---|---|---|---|
| no lock | `sprite.lock { held: true }` | none | `lockedBy = attempt`; new attempt context |
| locked by another attempt | `sprite.lock { held: true }` | none | `IllegalTransition` (SO3) |
| any | `sprite.lock { held: false }` | none | unchanged; attempt ends |
| locked | `sprite.answering`, `sprite.census`, `sprite.lookup` | same `attempt` | records the value in the attempt context |
| locked | `sprite.reserve` | SO2, SO4, SO5 | `record = { epoch, phase: "reserved" }` |
| locked | `sprite.spawn` | `epoch == record.epoch`, `outFrom == reserve.outFrom` | unchanged |
| locked | `sprite.recover-exit` | SO4 for `started` | attempt ends |
| locked | `sprite.unlock` | same `attempt` | lock released |
| any | `sprite.start-recorded` | matches the modeled record after the preceding product step | unchanged |
| any | `sprite.starting` | `record.phase == "reserved"` and `record.epoch == epoch` (resume), or no prior worker (first launch) | `owner = (pid, boot, born, epoch)`; record phase `starting` |
| any | `sprite.starting-refused` | `record.epoch != epoch` or `record.worker` set | unchanged |
| any | `sprite.attached`, `sprite.stable` | owner epoch and pid match (SO6) | phase advances |
| any | `sprite.write` | SO6 | `lastWrite = n` |
| any | `sprite.replay`, `sprite.replay-start`, `sprite.admit`, `sprite.missing`, `sprite.hook-forwarded` | SO7 | replay state advances |
| any | `sprite.lookup { result: "absent" }`, then `sprite.absent-confirmed` | SO5 | `lastLookup[name] = "absent"` |
| any | `sprite.absent-recorded` | SO5 | `absentRecorded = true` |
| any | `sprite.input-*` | SO8 | input state advances |

State classes: an entity with no lock held and no attempt in progress is `final`. An attempt that ended through `sprite.recover-exit` with any reason other than `started`, before any `sprite.reserve`, is `early-exit`. A locked attempt with no `sprite.unlock`, a `sprite.spawn` with no `sprite.starting` or `sprite.starting-refused`, and a resume replay with no `sprite.admit` or `sprite.missing` are `open`.

### Invariants

| Id | Rule | Class on violation |
|---|---|---|
| SO1 | A worker's identity is the tuple `(pid, boot, born, epoch)`. `sprite.starting` must follow a `sprite.spawn` with the same epoch, and the start record's phase must be `reserved` for a resume. Every later step for that worker names the same pid and epoch | `IllegalTransition`, `StateMismatch` |
| SO2 | `sprite.reserve.fromEpoch` equals `record.epoch` and `sprite.reserve.epoch` equals `record.epoch + 1`. Epochs never decrease. A `sprite.starting` accepted for an epoch other than the current record's is a `StateMismatch` | `StateMismatch` |
| SO3 | `sprite.reserve` and `sprite.spawn` appear only inside an attempt that holds the lock. Two attempts never hold the lock at once | `IllegalTransition` |
| SO4 | `sprite.reserve` requires, inside the same attempt, `sprite.answering { answering: false }` and `sprite.census { gone: true }` for the identity in the current record. A `sprite.process-observed { alive: true }` for that identity at the census breaks the rule, because a second writer would start while the first runs | `ForbiddenTransition` |
| SO5 | `sprite.reserve` requires `sprite.lookup { result: "present-owned" }` after the census in the same attempt. After `sprite.lookup { result: "absent" }`, the attempt ends with `sprite.absent-confirmed` and `sprite.recover-exit { reason: "absent" }`, and no reserve or spawn follows. `sprite.absent-confirmed` and `sprite.absent-recorded` require a prior lookup that returned `absent` for the same name with no later `present-owned`. After `sprite.absent-recorded`, no `sprite.reserve` or `sprite.spawn` appears for the session; any replacement worker belongs to a new session | `IllegalTransition`, `ForbiddenTransition` |
| SO6 | `sprite.attached`, `sprite.stable`, and `sprite.write` name the current owner's epoch and pid. `sprite.write.n` increases strictly, and on a resumed epoch the first `n` is greater than `outFrom`. A step from an earlier owner after a newer `sprite.starting` breaks the single writer rule | `AuthorityStale`, `StateMismatch` |
| SO7 | On a resumed epoch, `sprite.admit` requires `sprite.replay { result: "match" }` with `matchedBytes == expectedBytes`, `expectedBytes` equal to the `sprite.journal-observed.bytes` for that epoch, and a matching `sprite.replay-start` when a start was pending. A `sprite.replay { result: "mismatch" }` must be followed by `sprite.missing { reason: "mismatch" }` and no `sprite.admit`. A `sprite.hook-forwarded` before `sprite.admit` on a resumed epoch breaks the rule | `StateMismatch`, `ForbiddenTransition` |
| SO8 | A `sprite.input-send` for a request id whose `sprite.input-intent` belongs to an earlier epoch breaks the rule; a restored input is classified and never re-sent. A `sprite.input-replay { replayed: true }` requires `screenCursor == lastOut`. A `sprite.input-welcome { state: "delivered" }` requires a non-null frame, `final: true`, and `frame <= lastApplied <= sprite.runner-observed.lastApplied`. Any other numbered frame is welcomed as `uncertain` with `retired: true`. A restored `input-intent` with no local delivery is `uncertain` | `DuplicateDispatch`, `ForbiddenTransition`, `StateMismatch` |

### Early-refusal rules

Each early return in `SpriteWorkerRecovery.recover` maps to a `sprite.recover-exit` reason. An attempt that ends early passes when no `sprite.reserve` or `sprite.spawn` appears in it and the attempt closes with `sprite.unlock`. A `sprite.lock { held: false }` is a complete early exit by itself, because the lock was busy.

### Crash-prefix rules

| Cut point | Durable state | Required after `host.restart` |
|---|---|---|
| `after-lock` | Start record unchanged | A new attempt may take the lock. No step from the earlier attempt appears |
| `after-reserve` | Record `{ epoch: e, phase: "reserved" }`, no worker | `sprite.census { gone: true, basis: "no-identity" }` is legal. A new reserve must name `fromEpoch: e`, `epoch: e + 1` |
| `after-spawn` (before `starting`) | Record reserved at `e`; the simulated worker process may be alive with no recorded identity | A new reserve at `e + 1` is legal. A late `sprite.starting { epoch: e }` from the old process must appear as `sprite.starting-refused`. Any `sprite.write` from it breaks SO6 |
| `after-starting` | Record `starting` with identity `(pid, boot, born, e)` | The census must judge that identity. SO4 applies |
| `after-input-intent` | Journal holds `input-intent`, maybe a numbered frame | `sprite.input-restored { state: "uncertain" }`, then `sprite.input-welcome` classified by SO8. No `sprite.input-send` for that request id in the new epoch |

### Scenarios

| Id | Outcome | Required observations | Forbidden |
|---|---|---|---|
| SS1 | terminal | `sprite.lock { held: true }`, `sprite.answering { answering: false }`, `sprite.census { gone: true }`, `sprite.lookup { result: "present-owned" }`, `sprite.reserve`, `sprite.spawn { resume: true }`, `sprite.starting`, `sprite.journal-observed`, `sprite.replay { result: "match" }`, `sprite.admit`, `sprite.attached`, `sprite.stable`, `sprite.unlock` | `sprite.hook-forwarded` before `sprite.admit` |
| SS2 | early-refusal | `sprite.answering { answering: true }`, `sprite.recover-exit { reason: "answering" }` | `sprite.reserve` |
| SS3 | early-refusal | `sprite.census { gone: false }`, `sprite.recover-exit { reason: "census-alive" }` | `sprite.reserve` |
| SS4 | early-refusal | `sprite.lookup { result: "absent" }`, `sprite.absent-confirmed`, `sprite.absent-recorded`, `sprite.recover-exit { reason: "absent" }` | `sprite.reserve`, `sprite.spawn` |
| SS5 | early-refusal | Two concurrent attempts; one `sprite.lock { held: false }` | a second `sprite.reserve` for the same epoch |
| SS6 | crash-cut | `sprite.reserve`, `host.crash { point: "after-reserve" }`, `host.restart`, `sprite.census { basis: "no-identity" }`, a second `sprite.reserve` with a higher epoch | none |
| SS7 | crash-cut | `sprite.spawn`, `host.crash { point: "after-spawn" }`, `host.restart`, `sprite.reserve` at the next epoch, `sprite.starting-refused` for the earlier epoch | `sprite.write` from the earlier epoch |
| SS8 | terminal | `sprite.replay { result: "mismatch" }`, `sprite.missing { reason: "mismatch" }` | `sprite.admit` for that epoch |
| SS9 | crash-cut | `sprite.input-intent`, `sprite.input-send`, `host.crash { point: "after-input-intent" }`, `host.restart`, `sprite.input-restored { state: "uncertain" }`, `sprite.input-welcome { state: "uncertain", retired: true }` | `sprite.input-send` for the same request id |
| SS10 | terminal | `sprite.runner-observed`, `sprite.input-welcome { state: "delivered", final: true }` | none |

## Red mutant table

A mutant is one deliberate defect. Each mutant must make `checkTrace` fail with the listed class and rule. If it passes, the checker or the emitter has lost a rule, and the test fails.

Two kinds of mutant appear below. A **product mutant** changes behavior through an injection point the simulator already owns: a ledger or pipeline double, a provider target double, the `gone` argument of `SpriteWorkerRecovery`, the fake Sprites API, the fake `start` function, a monkeypatched `TeamService` method in the scheduler fixture, or direct edits to sealed records between steps. Product mutants prove that the emitter and the checker together catch a real defect. A **trace mutant** rewrites a recorded passing trace by dropping, duplicating, reordering, or editing steps. Trace mutants cover invariants with no existing injection point. This design adds no test-only seam to production code beyond the tracer itself.

### Engine mutants

| Id | Mutation | Expected failure |
|---|---|---|
| E1 | Check an empty trace | `CoverageBreach` (vacuity) |
| E2 | Check a passing trace with `required: []` | `CoverageBreach` (vacuity) |
| E3 | Delete one middle step from a passing trace, keeping later `seq` values | `CoverageBreach` (sequence gap) |
| E4 | Arm a seam and delete every emit site inside it | `CoverageBreach` (`impl.silent`) |
| E5 | Record a payload string with a space through `MemoryTraceSink` | `CoverageBreach` (`trace.invalid`) |
| E6 | Set `schemaVersion: 2` on one step | `IllegalTransition` |
| E7 | Add an undeclared payload key | `IllegalTransition` |
| E8 | Record a `perm.observed` step with `source: "product"` | `IllegalTransition` |
| E9 | Remove the final step of a terminal trace with no `host.crash` | `MissingObservation` |
| E10 | Remove one required kind from a passing trace and renumber `seq` | `MissingObservation` |

### Permission delivery mutants

| Id | Invariant | Kind | Mutation | Expected failure |
|---|---|---|---|---|
| M-PD1a | PD1 | trace | Drop `perm.commit1` and renumber | `IllegalTransition` PD1 |
| M-PD1b | PD1, PD7 | product | Ledger double acknowledges `set(intent)` without writing until after `answer` resolves; crash at `during-send` | `StateMismatch` PD7 (`perm.observed` shows `none` where the model has `intent`) |
| M-PD2 | PD2 | product | Pipeline double whose `applicable` ignores the authority hash; the harness changes authority after Commit 1 and the target delivers | `AuthorityStale` PD2 |
| M-PD3 | PD3 | product | Ledger double returns `undefined` from `get` for `uncertain` rows; the request is handled again | `DuplicateDispatch` PD3 |
| M-PD4a | PD4 | product | Ledger double maps `intent` to `refusal` on `get` after restart | `StateMismatch` PD4 |
| M-PD4b | PD4 | trace | After `perm.prior { state: "intent" }`, insert `perm.decision` and `perm.send` | `ForbiddenTransition` PD4 |
| M-PD5 | PD5 | trace | Move `perm.unknown-cleared` before `perm.commit2` | `IllegalTransition` PD5 |
| M-PD6 | PD6 | product | Ledger double writes `receipt` for every terminal state; the target answers `uncertain` | `StateMismatch` PD6 (`perm.observed` disagrees with the modeled `uncertain`) |
| M-PD7 | PD7 | product | Journal double throws on the `intent` record after the ledger write. On 0ac5a92b this leaves ledger `refusal` with no journal record. A second variant runs a `live-not-ok` refusal, which on 0ac5a92b writes the journal and leaves the ledger `none` | `StateMismatch` PD7 |
| M-PD8a | PD8 | product | Pipeline double returns `allow` for a request whose `perm.request.requestClass` is `money` | `ForbiddenTransition` PD8 |
| M-PD8b | PD8 | product | The request object passed to the product carries `destructive: false` while the harness's `perm.request` records `destructive: true`, and the pipeline double returns `allow` with `strongTier: false` | `ForbiddenTransition` PD8 |
| M-PD9 | PD9 | trace | Append `perm.commit1` after `perm.refused-before-intent` in the same handle | `IllegalTransition` PD9 |

M-PD7 fails against the 0ac5a92b code by design. It is the baseline red that the `spec-perm-delivery` transactions turn green. The test file marks it `todo` until that change lands, then makes it a required pass. Green M-PD7 controls run the same faults against the transactional code. The intent fault expects `perm.observed { ledger: "none", journal: "none" }`, and the `live-not-ok` refusal expects `perm.observed { ledger: "refusal", journal: "refusal" }`.

### Git delivery mutants

| Id | Invariant | Kind | Mutation | Expected failure |
|---|---|---|---|---|
| M-GD1 | GD1 | product | The existing `skip-family-gate` fault in `tests/fixtures/delivery-review-sim.ts`: the reviewer shares a family with a writer, and the gate passes | `StateMismatch` GD1 |
| M-GD1a | GD1a | product | The existing `drop-writer` fault: one writer's family is missing from the stored lineage | `StateMismatch` GD1a |
| M-GD2 | GD2 | product | Monkeypatch `assertDelivery` to a no-op, integrate a new head after approval, then launch delivery | `AuthorityStale` GD2 |
| M-GD3 | GD3 | product | Change the configured delivery policy after the gate and patch `assertDelivery` to a no-op | `AuthorityStale` GD3 |
| M-GD4 | GD4 | trace | Duplicate `git.dispatch` with a different `memberId` before the attempt is cleared | `DuplicateDispatch` GD4 |
| M-GD5a | GD5 | product | Strip `deliveryAttempt` from the stored record between crash and restart | `StateMismatch` GD5 |
| M-GD5b | GD5 | trace | After restart with an attempt present, insert `git.dispatch` for a new member | `ForbiddenTransition` GD5 |
| M-GD6a | GD6 | trace | Replace `git.report { kind: "delivery" }` with `kind: "pull-request"` before a `git.recorded { method: "merge" }` | `IllegalTransition` GD6 |
| M-GD6b | GD6 | trace | Set `git.goal-evidence { accepted: true, source: "agent-report" }` | `ForbiddenTransition` GD6 |
| M-GD6c | GD6 | trace | Insert a second `git.dispatch` for a head already recorded as merged | `ForbiddenTransition` GD6 |
| M-GD7 | GD7 | trace | After a failed publish, set `git.publication.commit` to null while an earlier commit was published | `StateMismatch` GD7 |
| M-GD8 | GD8 | trace | Set `remoteHead` on a `no-publication` reconciliation report | `StateMismatch` GD8 |
| M-GD9 | GD9 | trace | After `git.revision`, insert `git.dispatch` that reuses the earlier gate | `AuthorityStale` GD9 |
| M-GD10 | GD10 | trace | After `git.hold`, insert `git.dispatch` for the same head and round | `ForbiddenTransition` GD10 |

The existing `change-reviewer` fault in `delivery-review-sim.ts` stays a simulator invariant check (`accepted-review`). The trace checker also sees it as `StateMismatch` GD1, because the review step names a reviewer whose approval does not match the gate's head.

### Sprite ownership mutants

| Id | Invariant | Kind | Mutation | Expected failure |
|---|---|---|---|---|
| M-SO1 | SO1 | trace | Remove `sprite.spawn` before `sprite.starting` | `IllegalTransition` SO1 |
| M-SO2 | SO2 | product | The fake `start` function launches the worker with `epoch - 1`; the worker's `starting` succeeds against a hand-edited record | `StateMismatch` SO2 |
| M-SO3 | SO3 | trace | Interleave two attempts so both hold the lock and both reserve | `IllegalTransition` SO3 |
| M-SO4 | SO4 | product | The injected `gone` returns `true` while `sprite.process-observed` reports the recorded identity alive | `ForbiddenTransition` SO4 |
| M-SO5a | SO5 | trace | After `sprite.lookup { result: "absent" }`, insert `sprite.reserve` and `sprite.spawn` | `ForbiddenTransition` SO5 |
| M-SO5b | SO5 | trace | Emit `sprite.absent-recorded` with no prior absent lookup | `IllegalTransition` SO5 |
| M-SO6 | SO6 | product | The simulated old worker keeps checkpointing output after a newer epoch's `sprite.starting` | `AuthorityStale` SO6 |
| M-SO7a | SO7 | product | Construct `MemberPty` with a `Replay` whose `pendingOutput` is truncated relative to the simulated journal | `StateMismatch` SO7 (`expectedBytes` differs from `sprite.journal-observed.bytes`) |
| M-SO7b | SO7 | trace | Insert `sprite.admit` after `sprite.replay { result: "mismatch" }` | `ForbiddenTransition` SO7 |
| M-SO8a | SO8 | product | Clear `SpriteInputs.receipts` after restore, then submit the same request id | `DuplicateDispatch` SO8 |
| M-SO8b | SO8 | product | Pass `lastApplied + 1` to `SpriteInputs.welcome` | `StateMismatch` SO8 |
| M-SO8c | SO8 | trace | Set `sprite.input-replay { replayed: true }` with `screenCursor != lastOut` | `ForbiddenTransition` SO8 |

### Green controls

Each domain also runs controls that must pass: the scenario corpus above, a product run where the lock contention of SS5 uses two real `SpriteWorkerRecovery` instances over one session directory, a Git run where a mismatched reconciliation report produces `git.report-refused` and no `git.report`, and a permission run where `pipeline.applicable` turns false inside `answer` and the target reports `refusedBeforeSend: true`. A control that fails means a rule is too strict.

## Simulator integration and npm run check

### Test files

| File | Role |
|---|---|
| `tests/conformance-check.test.ts` | Engine unit tests and engine mutants E1 to E10. Replays committed JSONL fixtures |
| `tests/conformance-seam.test.ts` | The zero-overhead rule, the composition root rule, and the import independence rule |
| `tests/conformance-permission-delivery.test.ts` | Scenarios PS1 to PS14, mutants M-PD1a to M-PD9, green controls, on real `InteractivePermissionDelivery` with a real `EvidenceStore` |
| `tests/conformance-git-delivery.test.ts` | Scenarios GS1 to GS10, mutants M-GD1 to M-GD10 on the scheduler fixture used by `tests/fixtures/delivery-review-sim.ts` |
| `tests/conformance-sprite-ownership.test.ts` | Scenarios SS1 to SS10, mutants M-SO1 to M-SO8c on real `SpriteWorkerRecovery`, `SpriteWorkerStarts`, `SpriteInputs`, and `MemberPty` with fake census, API, journal, and runner |
| `tests/fixtures/conformance/*.jsonl` | One passing trace per scenario and one failing trace per trace mutant, committed for review |

Every file ends in `.test.ts`, so `scripts/run-tests.mjs` (L536) runs it in `npm run check`.

### Seeded simulators

Each domain test has a seeded simulator that follows the pattern in `tests/verdict-crash-sim.test.ts`:

1. `mulberry32(seed)` drives operations, faults, and crash points. The seed is printed in every failure with the rerun variable.
2. Environment variables per domain: `CONFORMANCE_PERM_SEED`, `CONFORMANCE_GIT_SEED`, `CONFORMANCE_SPRITE_SEED` for one seed; `*_SEEDS` and `*_BASE` for a range. The default corpus is 12 seeds per domain.
3. Each seed runs with a fresh `MemoryTraceSink`. The harness inserts `host.crash` and `host.restart` at the chosen cut point and emits the harness read-back kinds.
4. After the seed finishes, the test derives the scenario from the seed's script: the outcome, the required kinds for the operations it ran, and the forbidden kinds for its faults. It calls `checkTrace` and fails with the rule, `seq`, entity, and the trace as JSONL.
5. The existing simulators also attach a sink. `tests/team-run-sim.test.ts` passes a sink into the delivery simulation and checks every seed against the Git machine. `tests/sprite-worker-start-sim.test.ts` passes a sink into `SpriteWorkerStarts` and checks the start record steps against SO1 to SO3. The permission crash simulator specified in `spec-perm-delivery` checks every seed against the permission machine. Their own invariants stay as they are.

Coverage floors over the default corpus, in the style of ADR 0018 section 3:

| Domain | Floor |
|---|---|
| Every machine | Each product kind in the vocabulary appears at least once. Each outcome (`terminal`, `early-refusal`, `crash-cut`) appears in at least 3 seeds |
| Permission delivery | Each crash cut point in the crash-prefix table appears at least once. Each refusal reason except `not-wired` and `not-ready` appears at least once |
| Git delivery | Each crash cut point appears at least once. Both `merge` and `pr` modes appear |
| Sprite ownership | Each `sprite.recover-exit` reason except `channel-missing` appears at least once. `after-spawn` appears at least twice |

A floor miss fails the test as a `CoverageBreach` for the corpus, so a generator change that stops reaching a path is caught.

### Fixtures

Each committed JSONL fixture is rebuilt from typed TypeScript in the test, compared byte for byte with the committed file, and then replayed. A schema change must update the fixtures in the same commit, as Buzz's `replay_fixtures` test requires ([`LIMITS.md`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-conformance/LIMITS.md)). To refresh after an intended schema change, run `CONFORMANCE_UPDATE=1` with the test command below.

### Commands

From a checkout on the workstation, every command dispatches to the enrolled cloud runner:

```sh
npm run check
python3 scripts/cloud-check.py -- node --test tests/conformance-check.test.ts tests/conformance-seam.test.ts
python3 scripts/cloud-check.py -- node --test tests/conformance-permission-delivery.test.ts
python3 scripts/cloud-check.py -- node --test tests/conformance-git-delivery.test.ts
python3 scripts/cloud-check.py -- node --test tests/conformance-sprite-ownership.test.ts
```

Read each file's result from its exit status, per `AGENTS.md`. Keep the cloud receipt with the result.

### Cost

The checker is linear in trace length with small per-entity maps. A seed produces under 2,000 steps. The added wall time per domain at the default corpus is bounded by the simulator itself. The implementation pull request records the measured duration of each new test file on the runner, and the target is under 30 seconds per file at the default corpus.

## Limits

This section follows Buzz's `LIMITS.md`. A green run means less than it may appear to.

1. **Not a proof.** A pass says that the executions that ran with tracing on emitted traces the rules accept. Coverage is execution coverage. A path that no seed reaches is unchecked. The coverage floors catch a generator that stops reaching a known path. They cannot find a path nobody listed.
2. **Armed seams only.** The checker sees only the four armed seams and the emit sites listed in this document. A new code path that changes delivery, dispatch, or worker ownership without emitting is invisible until code review adds its emits and its guard.
3. **Single process, single host.** Each trace comes from one simulated host process and its fakes. It does not cover two hosts sharing state, a runner on another machine, or a Sprite runner's internal behavior beyond what the fake runner reports.
4. **Untimed.** The rules have no clock. `RETRY_NOT_HANDLED_MS`, `STABLE_LINK_MS`, the publication backoff, the 750 ms input wait, and the retry budget timing are outside the checker. A bug that appears only under specific timing is in scope only if it produces an out-of-order or duplicate step.
5. **External effects are modeled.** The checker trusts the target double's `refusedBeforeSend`, the fake GitHub world's merge state, and the fake process table. If a real provider writes despite reporting a refusal, or GitHub merges without the fake noticing, the checker cannot know. The fidelity of each fake bounds what a pass means.
6. **Rule bugs.** The checker re-implements the rules from `PRODUCT.md`, this document, and `spec-perm-delivery`. If those documents are wrong, the product and the checker can agree on the wrong behavior. The separate `behavior-checker.ts` models in `docs/behavior-verification.md` are the place to check the rules themselves, and this design does not add one.
7. **Observation only.** Production runs `NOOP_TRACER`. Production therefore produces no conformance signal, and turning tracing off changes nothing about how the host decides. The value of the checker comes entirely from the tests that run it.
8. **Safety only.** The checker has no liveness rules. A run that waits forever for reconciliation passes, as long as it never repeats an uncertain effect.

## Cross-spec touchpoints

| Spec | Touchpoint |
|---|---|
| `spec-perm-delivery` (`docs/superpowers/specs/2026-12-29-atomic-permission-delivery-design.md`) | Owns the Commit 1 and Commit 2 transactions, `refusedBeforeSend`, the crash cut names, and the permission crash simulator. This document fixes the `perm.*` vocabulary and the emission points: `perm.commit1` and `perm.commit2` after their transactions return, `perm.send` immediately before `target.answer`, and `perm.unknown-cleared` after Commit 2. M-PD7 is the baseline red that Commit 1 turns green |
| `spec-audit-witness` (`docs/superpowers/specs/2026-12-29-witnessed-audit-checkpoints-design.md`) | The `audit: boolean` payload field on `perm.commit1` and `perm.commit2` records whether `AuditChain.appendInTx` ran inside the transaction. The `audit-held` refusal reason records the `AuditGate` check that runs before Commit 1. The checker does not inspect the chain; that spec's simulator does |
| `spec-authority-fence` (`docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`) | When `AuthorityStamp` generations land, `authorityHash` includes them, and the harness `perm.authority` step reports each revoke or identical regrant as a new hash. PD2 then covers revoke and regrant during delivery with no change to the checker |
| `spec-blackboard` (`docs/superpowers/specs/2026-12-29-blackboard-reconciliation-design.md`) | No shared state. Its `entry_changes` journal could later receive a fourth machine with the same engine |

## Implementation order

1. Land `conformance/trace.ts`, `machine.ts`, `check.ts`, `tests/conformance-check.test.ts`, and `tests/conformance-seam.test.ts`, with engine mutants E1 to E10. No product file changes yet.
2. Land the permission machine and its emit sites in `permission-delivery.ts` against the 0ac5a92b behavior, with M-PD7 marked `todo`. Land `spec-perm-delivery`'s transactions next, then make M-PD7 a required pass.
3. Land the Git machine and its emit sites in `team-launcher.ts`, `team-consumer.ts`, `team-publisher.ts`, `teams.ts`, and `goal-relay-evidence.ts`. Attach the sink in `tests/team-run-sim.test.ts`.
4. Land the Sprite machine and its emit sites in `sprites/`. Attach the sink in `tests/sprite-worker-start-sim.test.ts`.
5. Add the coverage floors once each domain's corpus is stable, and record the measured test durations in the pull request.

Each step runs `npm run check` once on the cloud runner. Step 2 changes authorization behavior through PD3's tightening of retries after a refusal, so it also gets an independent cross-family review.

## Open questions

1. Should a `refused` answer without `refusedBeforeSend` block a later send (PD3 as written) or allow it as 0ac5a92b does? Default: block it, as `spec-perm-delivery` requires. The product change belongs to that spec.
2. Should the checkers live under `packages/host/src/conformance/` or in a separate workspace package? Default: the host package, guarded by the import independence test. A separate package costs a build step and gains nothing while the only consumer is the host test suite.
3. Should a later step export each machine's transition table as a `behavior-checker.ts` definition so the rules themselves can be model checked? Default: no for this design. Revisit after the three machines have run for one release.
