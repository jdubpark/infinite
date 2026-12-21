# Implementing reliable search and selective optimization relays

Proposed implementation sequence, 21 December 2026. The [relay design](../specs/2026-12-21-selective-optimization-relay-design.md) defines the decision rule. The [Search Mode design](../specs/2026-11-18-search-mode-design.md) defines the existing command policy. This plan describes code boundaries and acceptance tests. The project tracker owns assignments, status and run evidence.

## First deliverable

Make one correct, unintegrated commit verifiable without changing integration. A real Git fixture reproduces the current failure. The base command fails, the member has the new commit, integration lacks it and the candidate returns `setup-failed`. A diagnostic transfer makes the candidate pass with integration HEAD unchanged. Two verification directories remain at the end of the fixture. The failing test and the fix belong together in the first review.

**Blocking work.** Establish candidate identity and lifetime before adding more sources of work. No live expansion until the command path can serialize, isolate, recover and attribute the work it already starts.

**Independent work.** Run the offline repair comparison and prepare the metric eligibility rule while the command path is repaired. These use separate fixtures. Neither needs live searches. Pilot the public numeric benchmark independently of the product.

**Shared state.** One integration owner changes the run dispatcher, operation types and recovery path. One evidence owner changes shared event types, migration and projection. The goal service owns handoff decisions. Land shared contracts before parallel edits that depend on them.

**Smallest split.** Keep the Git fix and regression independent of policy, schema and metric changes. Keep the observation release separate from any launch or prompt change. Each numbered change below ends at a reviewable boundary.

## Host data contracts

Paths in the implementation sections are relative to [the host source directory](../../../packages/host/src) unless specified. Proposed names below describe the boundary. Reuse existing fields and validators before adding storage.

| Data | Authority and identity | Consumer |
| --- | --- | --- |
| Captured candidate | Existing `run.searches[]` and contestant state, qualified by revision, task, search, member, base, captured commit and tree. | Verification and integration use the same identity. Never select by task ID alone across revisions. |
| Pending operation | `Stored.pending` plus search ID, operation ID, revision, effect kind, candidate or base identity, backend receipt reference and existing process witness. | The dispatcher, cancellation and recovery validate the same identity. A completion for a different operation cannot mutate the run. |
| Search event | Sealed run state first, then the existing outbox with an idempotent event key. Include launch generation or member and gate phase when events repeat. | Evidence projection for search status and assignment-level attribution. No second authoritative search state. |
| Relay decision | The pending goal launch owns a validated decision keyed by goal, revision, cycle and request ID. The settled cycle keeps bounded evidence references. | The host selects context and presents an owner-only explanation. Workers receive neither the decision nor the source observations. |
| Experimental checkpoint | A separate trial record binds base, parent, immutable tree, evaluator and input digests, source trial, treatment and contributor families. | The replay controller and protected evaluator. No production outcome or reviewed metric receipt can originate from this record. |

Keep new records optional for existing runs. Missing legacy information cannot establish eligibility. Never infer a revision when two assignments could share a task ID. A legacy open search without a provable assignment needs reconciliation before it can select or replay work. Preserve old outcomes and expose gaps rather than guessing historical attribution.

## A. Repair the command path

### A1. Verify an exact captured commit and clean up

Change `team-search-host.ts`, `team-workspace.ts` and the retention check in `team-retention.ts`. Use a new `tests/team-search-host-git.test.ts` alongside the mock adapter tests.

1. Create a temporary integration repository with a failing base and two isolated clones using the real workspace helpers. Edit an owned file and call `createTeamSearchHost` capture and gate methods. Stub only service callbacks outside the Git and command boundary. Count executions and verification directories before fixture teardown. Commit the failing regression first.
2. In a disposable verification checkout at the trusted base, fetch the recorded member commit by ID from the validated member checkout. Verify the exact tree and sole parent before running setup. Remove temporary remotes. Do not clone integration at an unavailable SHA, rely on a later clone inheriting `FETCH_HEAD`, or trust the current member branch tip. Keep ordinary final verification unchanged.
3. Keep the original member result reachable until its last gate or integration consumer settles. A moved ref must never redirect verification to a new commit. For measurement, keep the captured commit rather than substituting the cherry-picked head. Guard retention while the member is needed. Record the allocated destination before cloning so partial clones are cleanable. Use safe removal under the run root and preserve any directory held by an unconfirmed process.

**Proof.** Require base failure, a valid candidate pass before integration, an invalid candidate command failure and zero settled verification directories. Compare integration HEAD, refs, index and file contents before and after. Repeat after another task advances integration and after the member ref moves. A missing or mismatched object cannot run the check. Confirm that a failed setup and an interrupted command clean up after process exit.

### A2. Serialize work, validate pins and respect the selected backend

Add `gate` to `PendingOperation` in `teams.ts` and to the owner view in `team-state-schemas.ts`. Update `team-views.ts` and consumers of the pending kind without exposing private candidate fields. Extend dispatch and recovery in `team-operations.ts`, `team-command-fence.ts`, `team-recovery.ts` and the host adapter. Reuse the read and comparison logic in `pin-result.ts` with reads at the exact requested commit. Resolve the pinned goal record through `team-search-runtime.ts`.

* Check base blob, mode, pin digest and owned paths before admission. Repeat identity checks on the candidate. Reject changed, missing, unreadable or capped pins. Never read substitute files from a moving project checkout.
* Persist intent before work, then submit the completion through the run queue. Derive outstanding work from the sealed search state. Do not start a second operation inside a callback that still holds `stored.pending`. Keep deadlines observable while work is pending. Distinguish command failure from transport, setup, timeout and identity errors.
* Extract the backend execution step from `team-sprite-checks.ts` and `team-check-batch.ts`. Today the final-check path uses the integration workspace and records final checks. Give the gate its own explicit source, identity check and receipt sink. Verify the candidate tree on the remote side. Honor load holds, setup limits, the gate deadline and duplicate or stale receipts.
* Index controllers, delayed callbacks and launch cancellations by run and search. Reserve run-wide abort for run-wide actions. Stop the command before allowing cleanup or a successor operation. On restart, an interrupted gate must enter owner reconciliation. Refuse automatic check recovery or speculative re-execution for that gate.

**Proof.** Exercise changed mode with identical bytes, a pending ordinary operation, a shorter configured check timeout, an unavailable Sprite, a wrong-tree receipt and a command that survives cancellation. End one search while another has queued or running work. Restart at intent, process start, receipt and cleanup. Require one operation at a time, no duplicate command and no obsolete callback mutating the run.

### A3. Integrate in plan order and measure at the correct boundary

Route stopped results in `team-stepper.ts` and `team-consumer.ts` through `team-search-runtime.ts` before ordinary plan-order parking for live contestants only. Persist arrival once. Let `search-engine.ts` choose the winner in capture order. Replace immediate winner and release callbacks in `team-search-host.ts` with ordinary plan-order dispatch. Keep the original no-pass release behavior and handle a released primary's scope violation normally.

For measurement, `onTaskIntegrated` records the original result only. Dispatch a common boundary once per revision after all integrations and idle members, before final checks. Derive the time allowance from the eligible waiting set. Enforce the window even behind a load hold. Defer the final check until all gate operations settle or the host reconciles an interruption.

**Proof.** Run a two-task scenario where task two finishes first. Its candidate can pass before task one finishes, yet integration stays ordered. Repeat with release, empty work, an expired deadline, conflicting integration and a restart between selection and integration. In measure mode assert zero challengers, no early gate, no overlap and exactly one first final-check round.

### A4. Isolate participants and prepare challengers consistently

Share the ordinary member preparation step in `team-launcher.ts` with `startChallengers`. Retain configured setup, read-only validation after setup, repository graph handling, model and provider checks, launch limits and the spend fuse. Split preparation from assignment so a challenger cannot replace the primary task owner or recursively admit another search. Recheck spare slots, reserve and profile eligibility when preparation settles. Account for late launch receipts after cancellation.

Build one host-owned visibility predicate keyed by run, revision, assignment, author and integrated result. Use it in `team-prompts.ts`, `evidence/host-entries.ts`, `evidence/blackboard.ts` and `evidence/entry-reads.ts` before filtering, pagination, digest construction or serving a body. Cover historical continuations and recovery prompts. Route a challenger permission prompt to the existing leave transition before delegation and invalidate any outstanding automated decision for it.

**Proof.** Put distinct markers in primary and challenger reports, findings, handoffs and blockers. Test prompt text, context, launch digest, filtered queries, direct reads by known ID and replacement contexts. Verify that an integrated winner becomes visible and a losing marker stays private. Preserve real owner directions and dependency contracts. Exercise a setup-dependent project and a permission race with late delivery. No challenger denial triggers a replacement.

### A5. Make search outcomes observable without changing routing

Wire the [specified events and records](../specs/2026-11-18-search-mode-design.md#part-6-records) through `team-search-runtime.ts`, `team-outbox.ts`, the evidence writer, `outcome-projector.ts`, outcome storage and `routing-posterior.ts`. Include admitted, started, widened, captured, gated, resolved, abandoned and measured transitions. Keep search details out of general member views.

* Persist the armed assignment marker before terminal events. Resolve it by run, revision and task for every contestant and replacement. Handle out-of-order delivery and reconciliation without exposing unclassified experimental rows to routing. Measure and pre-arm abandonments stay in production. Rebuild derived routing data affected by a corrected classification.
* Count every applied start in the project's rolling denominator. Persist widened outcomes, pause state and explicit resume. Serialize project decisions through the existing single writer. Restore history before admitting more work. Exercise concurrent runs and a late challenger receipt after a search closes.
* Provide owner-only search status with skip reasons, pass/failure causes, rescues, time and measured usage coverage. Keep unavailable evidence explicit. Refuse new admissions when the required evidence store cannot record them.

**Proof.** Replay duplicates, terminal-before-start, lost delivery, reassignment with the same task ID, paused projects and restart. Compare routing inputs before and after adding live searches. The production posterior must be unchanged by their outcomes. Test the existing pause threshold and authorized resume. Run an owner-visible status check against the generated fixture.

## B. Test clean handoffs and automatic selection

### B1. Compare failed attempts in isolation

Use `eval-capture.ts`, `eval-miner.ts`, `eval-types.ts`, `team-replay.ts`, `eval-compare-jobs.ts` and the trial reuse rules. Start with one failure class at a time. Separate escalation, stall and specific repair. Inventory recoverable checkpoints first. Current replay capsules do not establish that the complete failed checkout is available. Where necessary, reproduce a failed attempt under the evaluation identity and freeze it once for all treatments. Mark irreproducible cases separately.

| Comparison | Hold constant | Change |
| --- | --- | --- |
| Current handoff versus fresh session | Code, scratch, permitted failure facts and time allowance | Session history, only where a true continuation exists |
| Fresh session with and without strategy notes | Same code, scratch, profile and required context | Optional prose |
| Fresh session with and without scratch | Identical selected files, profile and permitted context | Temporary artifacts |
| Retained partial code versus clean base | Same clean environment, objective and allowance | Unverified edits only |

A replacement that already starts a new session cannot serve as a continuous-session control. Never overwrite a failed workspace. Include treatment, checkpoint digest, evaluator version and isolation profile in trial identity to prevent cross-arm cache reuse. Keep experiment inputs and outputs out of production learning. Reuse [repair loop metrics](../specs/2026-11-26-swarm-inspector-and-repair-experiment.md) for comparable repairs and count escalations and stalls separately.

**Proof.** Match pairs by task and checkpoint. Report recovery through required checks and independent review, elapsed time, attempts, priced usage coverage, regressions and loss of valid work. Include failures and timeouts in the denominator. Missing checkpoints are a coverage gap. Stop a treatment that loses owner work or bypasses a required decision.

### B2. Record decisions without acting

Add a pure decision function for the [cycle rule](../specs/2026-12-21-selective-optimization-relay-design.md#decision-at-the-cycle-boundary). Parse the proposed policy in project configuration. Support only `off` and `shadow` in this release. Resolve profile and pin identity using `objective-receipts.ts`, `check-observations.ts` and `goal-metrics.ts`. Read existing reviewed evidence only. Keep the pinned mode and calibration reference inside private host state. Strip the proposed setting anywhere `team-prompts.ts` removes private project settings. Skip when current records cannot prove a required fact. Do not run a new measurement in shadow.

In `goals.ts`, evaluate only after scheduling allows the launch and the reviewed parent is known. Reuse the pending request across restarts. Keep the decision outside `TeamGoalContext`. Add a bounded reason and aggregate counts to the owner-only goal metrics read path. Count eligible boundaries, first proposed uses, skips by reason, failed creates and confirmed starts separately. A shadow observation can estimate coverage. It cannot establish a recovery or latency benefit.

**Proof.** Run identical generated histories with the feature absent, off and shadow. The same work must start with the same prompt bytes, permissions, attempt accounting and routing. Test both directions, exact equality, noise, non-finite values, mismatched versions, stale or missing pins, changed scope, owner pause and interrupted create. Check one disposition per request ID and at most one simulated use per revision. Include a standing goal at the repeated-failure pause. The launch count must remain zero even if the last pair qualifies.

### B3. Select a clean context for one scheduled cycle

After B1 and B2, replay the actual goal-cycle treatment on held-out metric goals. Preserve the latest reviewed parent. Keep `goal-cycle-digest.ts` and owner history intact. Store a handoff treatment marker before the first terminal outcome. Exclude treated outcomes from production routing without labelling them as command searches. Apply one context projection to `goals.ts` preparation and pending-launch refresh, `team-prompts.ts`, launch context, evidence tools and recovery. Explicitly preserve binding instructions, refusals and unresolved safety restrictions. Fall back to the ordinary context when safe separation is impossible.

Verify disposable worker homes and caches in `launch.ts`, provider adapters and Sprite placement. Audit `delivery-review.ts` across parent commits and checkouts. Carry all surviving author families even when workspace paths differ. Verify independent review coverage before any automatic delivery.

**Proof.** Use harmless markers in the previous workspace, advisory context, provider state and historical entries. A clean worker receives none of them and retains all authority markers. A later escalation cannot reintroduce omitted material. Exercise owner revocation, a crash after creation, an unknown author and a reviewer from an author family. Only after held-out evidence and owner enablement can `auto` apply at the next eligible scheduled cycle. No extra launch is permitted.

## C. Determine whether more workers help

Run this comparison separately from live command search and the first scheduled-cycle policy. It does not authorize parallel execution on a user's goal.

### C1. Calibrate the benchmark and evaluator

Use a public VLIW scheduling task first. In an isolated guest, compare the reference [NanoClimb](https://github.com/paradigmxyz/nanoclimb) behavior with a host-controlled trial on the same base, evaluator and inputs. Record reference version and capabilities. Keep any treatment requiring generated numeric hints outside Infinite's worker path. A wrapper must show per-child authorization, stop, spend, isolation, provenance and review controls before consideration for live use. Otherwise keep it as a reference.

Next profile `behavior-checker.ts` on frozen small and large models. Verify verdicts, explored counts, counterexamples, trace order, truncation and deterministic limit handling against the unchanged implementation before comparing throughput, memory or time. Hold machine class and runtime constant. Test cancellation and deadlines separately from deterministic equivalence. Drop a benchmark if a simple baseline saturates it. Counting upload requests alone cannot measure streaming performance.

### C2. Test one mechanism at a time

1. Compare continuous work, a fresh session with retained workspace and a serial clean relay from the same verified checkpoint. Hold model, objective, evaluator, allowance and restart opportunities constant for the two fresh arms.
2. Compare fixed restart intervals with the two-part referee. For the reference arm, use its 5% context checks, 12-minute fallback, reset threshold of 80 and 10 percentage points of extra context per stalled wave up to 40%. Test early-exit resume separately. Treat these as benchmark settings. Label active rewrites, repetitive tuning and premature stops on held-out sessions. `context-gauge.ts` exposes peak counts. Verify a live current-window signal, compaction handling, minimum activity and quiet-time fallback before scheduling any intervention. Measure referee cost and delay. A missing signal means continue.
3. Compare one worker with two of the same family, with the same total compute allowance. Repeat under equal elapsed time. Vary the model family separately. In the external reference only, compare a fixed target with stateless numeric targets spread across tight, medium and bold tiers. Compare independent chains, asynchronous sharing and two early workers followed by one finisher. Include cases that reward a temporarily worse design later.
4. Accept a submitted checkpoint while its author works. Freeze the artifact, check scope, execute outside the protected scoring process and confirm a gain beyond tolerance. Re-read the incumbent before promotion. Never promote on stale evaluation, a tie, a malformed result or a missing receipt. Test out-of-order completion, concurrent submissions, invalid descendants and a worker exit after a valid checkpoint.

**Decision.** Before a held-out comparison, record its input set, numeric baseline, target, acceptable cost increase, time limit, sample size from pilot variance and exact measurement command. Choose the primary outcome before running it. For latency, compare restricted mean time to verified target over the same horizon and report target-hit rates. Charge unresolved runs the horizon for that comparison. Show cost to target, best valid value at fixed time and spend, setup, review, unpriced usage and infrastructure failures separately. Use paired uncertainty intervals by independent task or seed. Repeated checkpoints are not independent trials.

Advance only when the prespecified improvement clears the practical minimum with uncertainty accounted for, the owner's cost limit holds and every correctness, permission, lineage and isolation check passes. An inconclusive result leaves the previous policy in place. A result on VLIW alone cannot enable parallelism for Infinite.

## Verification and release order

Run checks from the worktree being evaluated on an enrolled cloud runner. The first command is for the new regression once A1 adds the file. Keep process-table tests inside the private environment selected by the test runner. The other focused commands exercise existing boundaries. Run the full project check for host work. Record command, platform, snapshot and exit status. Use a fresh receipt after changes.

```sh
infinite-check -- node --import tsx --test tests/team-search-host-git.test.ts
infinite-check -- node --import tsx --test tests/search-engine.test.ts tests/search-engine-sim.test.ts tests/phase3-planning-search-and-repair.test.ts
infinite-check -- node scripts/run-tests.mjs --team-operation-failure
infinite-check -- node scripts/run-tests.mjs --team-check-stop
infinite-check -- node --import tsx --test tests/team-verification-reconcile.test.ts tests/team-sprite-checks.test.ts tests/team-retention.test.ts
infinite-check -- node --import tsx --test tests/team-prompts.test.ts tests/entry-reads.test.ts tests/blackboard-routes.test.ts tests/team-permission-agent.test.ts
infinite-check -- node --import tsx --test tests/outcome-projector-sim.test.ts tests/routing-posterior.test.ts tests/delivery-review.test.ts
infinite-check -- node --import tsx --test tests/goal-cycle-digest.test.ts tests/goal-metrics-sim.test.ts tests/metric-receipts.test.ts tests/eval-compare-jobs.test.ts
npm run check
```

For new durable state, extend the relevant seeded simulator or create a host-level one where the existing engine cannot model a crash. Print the seed, generate faults and mutations, check invariants after every step and require one caught mutation per invariant. In particular, exercise single-operation ownership, terminal launch cleanup, integration order, receipt identity, attribution under replay and one-use handoffs after compaction. Keep real Git, process, provider and Sprite tests for behavior a pure simulator cannot establish. Require independent review for changes to these boundaries.

| Release decision | Prerequisite | Failure response |
| --- | --- | --- |
| Command measurement | A1 through A5, recovery and configuration parity, owner selects `measure` | Stop new admissions. Reconcile pending operations and keep normal final checks. |
| Live command search | Trustworthy measured gate results, observed latency and permission behavior, an eligible project and explicit owner enablement | Pause searches, finish safe release or reconciliation and preserve the project brake. |
| Relay observation | B2 with unchanged execution and owner opt-in | Disable observation. Preserve existing receipts. |
| Automatic scheduled handoff | A4 isolation and A5 attribution contracts, B1 through B3, repeatable held-out goal-cycle benefit, owner opt-in | Revoke new clean handoffs. Restore ordinary context on the next safe cycle. Keep all work and history. |
| Additional workers or mid-session resets | A1 through A5, C1 and C2, a separate reviewed runtime design and owner authorization | Remain on the validated serial policy. |

No release changes the spend fuse, reviewer independence, configured permissions, integration writer count or task completion rules. No release requires a worker to see host-measured scores. A proposal to disclose generated targets must return for an explicit product decision.
