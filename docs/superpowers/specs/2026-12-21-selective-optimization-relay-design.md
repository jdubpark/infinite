# Selective optimization relays

Proposed design, 21 December 2026. [Implementation plan](../plans/2026-12-21-search-and-optimization-relay.md)

**Let the host choose a clean handoff when an authorized goal has stopped making measurable progress.** Start by recording which scheduled cycles qualify. The first live version changes only what the next scheduled cycle inherits. It cannot start another cycle, interrupt a worker, change a model or increase parallelism.

## Which mechanism owns the work

| Situation | Host action |
| --- | --- |
| Several tasks have separate paths and dependencies | Schedule ordinary team members. Keep shared contracts and dependency results. |
| A pinned command fails on the base and one passing patch is enough | Apply [Search Mode](2026-11-18-search-mode-design.md) when enabled and eligible. The first passing candidate in capture order wins. |
| A reviewer requests a correction, a required check fails or the owner must answer | Use the existing repair or decision path. Never restart to avoid a refusal. |
| A scheduled goal cycle starts from a reviewed, correct solution that misses one measured bound | Apply the eligibility rules below. A qualifying cycle may start without the previous strategy notes. |
| A worker escalates or stalls with partial work | Preserve the checkout. Compare other handoffs in isolated replay only. |

The owner selects the relay policy for a project. The scheduler applies it without a per-cycle prompt. Search configuration, automatic routing and project autonomy grant no relay authority. The [product rules](../../../PRODUCT.md#continuous-autonomy) continue to govern every launch, permission, review and delivery. An independent evaluator's provisional verdict retains its existing meaning. A score cannot complete a goal.

## Command search is a separate contract

The [November design](2026-11-18-search-mode-design.md#design) governs command eligibility, attempts, deadlines, release and the project brake. The following implementation decisions resolve its [open builder questions](2026-11-18-search-mode-design.md#left-to-the-builder). They apply to both gate modes where relevant.

### Bind verification to one captured result

The host records the run, revision, task, search, member, base commit, captured commit, tree, criterion version, command digest and pin digest. The base gate has no member result. The host derives all paths from run state. A worker cannot supply a repository path, command, score or commit to verify.

1. Resolve the owner criterion at the version pinned by the run. Require the configured command and every pinned regular file at the exact base, including blob and mode. Refuse overlap with any owned path in either direction. An unreadable pin is ineligible.
2. Retain the stopped member's clone and captured result ref while verification or integration can still need them. Create a disposable verification directory under the trusted run root. Start from the known base in integration. For a candidate, fetch the exact captured result directly from the retained clone into the disposable repository. Check the commit, its sole parent, tree, scope and pins before setup. Check out detached and require a clean tree. Never put candidate refs into integration for verification.
3. Run setup and the pinned command through the configured verification backend. A Sprite must receive the same candidate tree and return a matching receipt. A missing backend cannot silently move execution to the host. Check for unexpected changes after setup and verification. Keep gate receipts separate from final checks and reviewed metric observations.
4. Release the temporary directory on every settled path, including partial preparation and cancellation. If a process might still be alive, preserve the operation fence and the exact directory for reconciliation. Once safe, remove only the directory owned by that intent. Never remove the member's work as gate cleanup.

Missing objects, changed identity, missing receipts and incomplete transfers cannot count as a candidate losing on merit. Abandon the comparison and follow ordinary handling when safe. A scope violation retains its existing disposition. Preserve the design's candidate `fail-check` classification for a command failure, timeout or failed setup, with a separate cause for analysis. Only an actual in-time nonzero base command can arm a live search.

### Order, recovery and isolation

The host permits at most one recorded workspace operation at a time per run. A search shares this slot with ordinary work. Capture, gate, challenger preparation and integration must each wait for it. A gate records its intent before any process starts. Keep the 20-minute combined preparation cap and use the smaller of `gateMinutes` and `teams.checkMinutes` for the command. Respect load holds and the original allowance. The host continues to observe exits, owner stops and deadlines while an operation holds the slot.

| Event | Required transition |
| --- | --- |
| A live contestant stops with a result | Record arrival once, even if an earlier task is unfinished. Capture when allowed. Gate in capture order. |
| A contestant wins or the host releases the primary attempt | Queue the selected result for normal plan order. Integrate once after earlier tasks integrate. Reuse any existing capture. Apply the ordinary conflict and scope rules. |
| A measured task integrates | Save the original result identity. A cherry-picked integration head can differ from it. Wait until all tasks have integrated and no member is working, immediately before the first final checks of this revision. Open one measurement window for the waiting searches. |
| A measurement finishes or expires | Finish or abandon all remaining measurements inside the common window. Start final checks once the slot is free. Never change the selected result. |
| A challenger opens a permission prompt | Stop it and record a permission leave before any delegation. Never answer it or replace that challenger. Keep the primary attempt's ordinary permission handling. |
| One search ends | Cancel only its pending effects. Reject stale completions. Stop late challengers and settle their launch receipt exactly once. A run halt still covers all searches. |
| The host restarts | Reconcile any interrupted operation before resuming work. An interrupted gate blocks for the existing owner reconciliation process. Never replay its command automatically. Resume an idle search only from recorded state and original deadlines. |

Hide all unintegrated contestant reports and entries from other members, including later replacements. Apply the rule to prompts, context files, continuations, launch digests, filtered lists, direct reads and tool results. Keep legitimate owner direction and integrated dependencies visible. The host retains sealed evidence for the owner. A visibility filter alone cannot isolate sibling workspaces on a shared filesystem.

Classify the entire assignment by run, revision and task as `search` when the live search arms, before projecting terminal outcomes. Include later replacements. Measure mode and pre-arm abandonment retain ordinary attribution. Search evidence cannot update production routing or count as duel evidence. Derive the project share and safety pause from durable records. Serialize competing admissions and brake updates across runs of the same project. Preserve the fixed policy and owner resume rule.

## Automatic clean handoff

A relay starts a fresh worker from an accepted artifact. The first version uses the latest reviewed parent already selected by the goal service. Retain only project state authorized for that goal. It never substitutes an older high-scoring commit for that parent or drops later owner changes.

### Owner policy

The proposed project setting is `team.optimizationRelay`. The host validates it strictly and pins it at goal creation. A missing setting means `off`. A policy change cannot expand an existing goal's authority. Revocation prevents future clean handoffs immediately. Ordinary owner controls still govern whether the goal itself may run.

| Mode | Effect on a scheduled cycle |
| --- | --- |
| `off` | No extra record, evaluation, prompt change, scheduling change or launch. Existing projects stay here. |
| `shadow` | Record one host-only decision using evidence already available. Send the ordinary context. Never run a check or call a model to make this decision. |
| `auto` | Use the fixed rule below for a single clean handoff. This proposed mode stays unavailable until the rollout criteria in the plan pass. |

An enabled policy selects an approved measurement profile by command digest, metric name and unit. The profile records the protected evaluator and input versions, a finite nonnegative tolerance in that unit and the identity of the calibration evidence. Calibration must show repeatability on unchanged code. Unknown variance cannot default to zero. An owner may use zero only for a verified deterministic metric.

A profile applies only to the calibrated runner class and toolchain. Repeated measurements must use identical inputs and include the unmodified baseline. Freeze the tolerance before evaluating candidate work. A runner or toolchain change invalidates the calibration until the owner approves a new profile.

Shadow mode can only use existing receipts. If the host cannot establish a comparable pair, report what was missing. Do not relax the predicate to increase the number of recommendations.

### Decision at the cycle boundary

First let the existing goal scheduler decide whether another cycle may run. It checks standing-goal cadence, pauses, delivery, failure limits, authority and available resources. The relay can never turn a stop or a wait into a launch.

For this pilot, use the following ordered test. Record the first reason that prevents a clean start. Treat incomplete evidence as a skip. A failed ordinary launch guard still stops the launch.

1. Require an approved profile, a single active owner metric with one inclusive bound and a verified evaluator outside the write scope. Skip two-sided bounds, multiple competing objectives, elevated or unknown risk on the work carried forward, a scope change, another experiment, a pending permission or a specific repair. Preserve the original objective and every mandatory check.
2. Require two consecutive reviewed cycles with an unbroken parent link, passing correctness checks and matching objective version, metric, bound, pins, measurement profile, inputs and units. Use the reviewed head and final check round of each cycle. Require exactly one finite, unambiguous value for each. A missing cycle, later unreviewed work or a changed parent breaks the pair. Never bridge a gap by searching further back. A standing goal paused for repeated failures remains paused.
3. Convert each value to a signed miss. For `atMost`, use `value - target`. For `atLeast`, use `target - value`. A nonpositive current miss means the target is met. Require both misses to exceed the calibrated tolerance. If the older miss minus the newer miss exceeds tolerance, progress continues. Use the ordinary handoff.
4. Require evidence that the selected backend can isolate checkout and provider state, preserve complete contribution history and supply independent review. Require an intact authority record. If any mandatory context cannot be separated from strategy notes, use the ordinary handoff. Do not treat owner steering, denied actions or unresolved safety decisions as optional history.
5. Propose one clean handoff per goal revision at most. After a real clean start, preserve ordinary context for subsequent cycles of that revision. In shadow, mark the first qualifying cycle as the simulated use so repeated misses do not inflate the projected launch count. Keep the count of all eligible boundaries separately.

The host distinguishes the objective version from the record version. An intent check increments the record version even when it adds nothing. For each of the two reviewed cycles, reconstruct the exact record at launch. If the intent check was enabled, replay the completed independent check against that record. Accept only an empty check or advisory assumptions about a plan or detail. Require both launch digests, the replayed log entries and the complete current record to match. Any other write breaks the pair, including an owner edit that is later reversed. Keep the original versions on the stored records and receipts.

These two observations and the one-use cap are proposed pilot settings. The rule chooses context at an existing boundary. Numeric stagnation cannot terminate an active session.

For example, an owner requires at most 100 ms. Calibration gives a tolerance of 2 ms. Reviewed values of 114 and 113 qualify if the other checks pass. Values of 114 and 107 show progress. A current value of 101 is within the noise band and remains an unmet owner target. A current value of 100 meets the target. None of these decisions changes the owner's bound.

### State and recovery

The goal service owns an optional, versioned decision on the existing pending cycle launch. Use the same request ID across retries. Persist the decision with the launch before constructing worker context. The team receives the selected context through a host-only preparation path. Do not add the decision to a model-visible goal object.

| Record | Minimum host-held fields |
| --- | --- |
| Decision identity | Goal, goal revision, cycle, launch request ID, parent run and reviewed head, policy version and profile digest. |
| Evidence references | Two reviewed receipt identities, criterion and pin digests, comparison direction, calibration identity and any missing prerequisite. Retain original observations in their existing store. |
| Disposition | Mode, first skip reason or eligible, proposed context, effective context, whether the team started and the one-use marker. |

Revalidate the parent, revocation, pins and launch authority just before use. If only relay eligibility changed, use the ordinary handoff and record why. If the authorized base changed, let the goal service resolve it before launch. A crash after team creation must reconnect to that team by request ID. Never charge a second attempt or rebuild a different prompt for an existing team. Consume the one-use marker once the corresponding team creation is confirmed. A cancelled launch consumes no use. Keep the marker even after older cycle history is compacted.

If a clean cycle requires an intent check, hold its plan until an independent evaluator completes the check. This also applies to supervised goals. A temporary provider limit can defer the checker or select another approved independent evaluator. If no independent evaluator exists, block the plan. Check the proposed assignment before saving a provider switch.

Require live connectors before granting a clean handoff. After team creation, a connector refresh delays only starts that need it. Keep the reserved guest and its saved launch plan through recovery. Recheck the assignment before starting the provider.

Alongside existing goal metrics, show the owner whether the host proposed or applied a clean start, the reason, parent and evidence references. Separate proposed decisions from actual starts. Show missing observations as unknown. Exclude these records from worker APIs, routing training and automatic completion. Keep outcomes from an applied experimental handoff out of production learning. An ordinary shadow run retains its original outcome source.

### What crosses the boundary

The host builds a clean context from an allowlist for every receiving role. Preserve the reviewed project files and required repository guidance. Include the owner's objective, non-goals, current steering, applicable decisions and refusals, scope, mandatory verification instructions, unresolved safety questions and binding dependency contracts. Preserve required privacy and permission controls.

Omit prior strategy narratives, hypotheses, tuning scripts outside the reviewed tree, failed attempt notes, session history and advisory recall. Apply the selection to launch retries, role prompts, context files, recovery text and evidence reads. Do not rewrite repository history or delete the prior workspace. Archive the full original history under existing access and retention rules.

Keep measured values, metric trajectories, evaluation results, referee ratings, routing utility, usage and remaining fuse capacity out of worker prompts and indirect feedback channels. An owner-written target remains part of the task. Host-generated numeric stretch targets require a separate owner-approved product change.

A fresh provider session needs isolated state, scratch and caches. Prefer a disposable Sprite with verified separation. Allow another backend only after equivalent isolation and provider-supported credential management are demonstrated. Do not copy or rewrite live credentials to simulate a fresh user. Carry every author family whose code survives in the selected artifact across different checkouts. Unknown contribution history blocks automatic adoption.

## Experiments beyond the first release

[Paradigm's study](https://www.paradigm.xyz/writing/swarm-scaling-laws.md) makes fresh starts worth testing. Its [archive](https://github.com/paradigmxyz/nanoclimb/releases/tag/experimental-runs-v1) separates continuous work versus restarts from comparisons of retained handoff material. It also records a run stopped for reward hacking. These results justify separate tests of context, timing, width and evaluator integrity. They establish no rollout threshold for Infinite.

* For escalation and stall replacement, preserve the original work and compare a fresh worker with and without optional scratch or strategy notes. Keep a clean-base retry that omits partial code as a distinct treatment. Never discard owner work.
* For numeric optimization, compare one fresh worker with two workers of the same family before varying the model family. Test independent chains against shared improvements and an early pair followed by one finisher. A promising rewrite may temporarily score worse. Keep a separate chain in the comparison.
* For mid-session decisions, compare fixed intervals with a referee that requires both a completed implementation attempt and repeated tuning of a stable design. Continue when evidence is incomplete or the worker is rewriting a mechanism. Validate current context size, compaction and time signals first. Never infer a plateau from a usage peak.
* For asynchronous evaluation, let a worker submit an immutable checkpoint and continue. Use the authorized verification queue. Run candidate code separately from the protected scorer and expected outputs. Verify on fresh protected cases, then compare with the current best under a version check. Keep the incumbent on ties or changes inside the noise band. A later worker may inherit a verified improvement without waiting for all workers. Never alter an active worker's checkout.

Bind candidate and parent identities, evaluator version, inputs, authors and receipts before sharing. A score claim is insufficient. Quarantine any invalid result and its descendants, stop further promotion, restore the last independently verified selection and require a new final check and review. Preserve the evidence. A relay improvement never writes to integration directly.

The [NanoClimb reference](https://github.com/paradigmxyz/nanoclimb/tree/bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43) is useful for isolated public benchmark runs. Infinite should retain control of live scheduling unless a supervised wrapper can account for every child launch, permission, stop, cost and contribution. The pilot adds no nested runner, automatic mid-session stops, score feedback or new permission role.
