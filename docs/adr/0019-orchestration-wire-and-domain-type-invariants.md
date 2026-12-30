# ADR-0019: Orchestration Wire, Schema, and Domain Type Invariants

- **Status**: Accepted
- **Scope**: `packages/host/src/team-types.ts`, `packages/host/src/team-state-schemas.ts`, `packages/host/src/mission-types.ts`, `packages/host/src/goal-types.ts`, `packages/host/src/types.ts`, `packages/host/src/teams.ts`, `packages/host/src/team-launcher.ts`, `packages/host/src/team-operations.ts`, `packages/host/src/team-mcp.ts`, `packages/host/src/team-publisher.ts`, `packages/host/src/team-permission-agent.ts`, `packages/host/src/permission-headless-worker.ts`, `packages/host/src/missions.ts`, `packages/host/src/goals.ts`, `packages/host/src/goal-cycle-usage.ts`, `packages/host/src/workspace-checkpoint.ts`, `packages/host/src/worker.ts`, `packages/host/src/server.ts`, `packages/host/src/cmux/index.ts`, `packages/host/src/terminal-stream.ts`, `packages/host/src/client-transport.ts`, `packages/host/src/manager.ts`, `packages/remote/src/protocol.ts`, `tsconfig.type-tests.json`

## Context

The host's core orchestration and wire-contract modules (`team-types.ts`, `mission-types.ts`, `goal-types.ts`, `types.ts`) previously combined 329 lines of inline prose comments with flat optional-property bags that allowed impossible state combinations at compile time or runtime (such as a `published` member save carrying a `failure`, an `open` follow-up carrying `settledAt`, a `cloud` online execution state with `cloudReady: false` or a failure `reason`, a non-failed pending operation carrying `failureCode`, a `goalOutcomeSchema` `continue: true` paired with `"achieved"`, or a `team-answer` worker IPC mixing reviewer `coordinatorMemberId` and permission-agent `choice`). Encoding these contracts as strict TypeScript discriminated unions and applying runtime Zod validation at configuration, request, report, and session read boundaries removes impossible states while preserving wire and sealed-disk JSON compatibility and bringing all touched files to zero prose comments under `scripts/check-comments.mjs`.

## Decisions

### 1. Domain types and runtime validation

TypeScript checks the records that host code constructs. The host uses Zod where it reads configuration, requests, reports and session data. A TypeScript union alone cannot validate a record read from disk.

#### Team state

- `TeamMemberSavedWork` requires a repository, branch and commit for `published` and forbids a failure. Both `retrying` and `gave-up` require a repository, branch and failure and allow a commit. Both `nothing-to-save` and `lost` exclude all four fields. A lost save requires the reason `missing` or `discarded`.
- `buildTeamPendingOperation` constructs a `TeamPendingOperation`. Only a failed operation can carry `failureCode`. The builder pairs `sourceMemberId` with `sourceRole` and `processes` with `processesCheckedAt`.
- `TeamRun.checks` uses `TeamCheck`. A `RunningTeamCheck` has no finish time, exit code or scan. A `PassedTeamCheck` requires a finish time, permits only exit code zero when present and excludes scans. A `FailedTeamCheck` covers failed and interrupted checks, requires a finish time and allows a scan. The first round can be zero. `TeamOperations.replaceCheck` puts the finished object in the run before `metrics.record` matches it by identity.
- `TeamPermissionAgentDecision` mirrors the results of `PermissionHandled`. Both `allowed` and `rejected` require a delivery receipt. A rejection requires a code. The `owner` result requires an interrupt class. Only `undeliverable` and `stale` allow a refusal or uncertain delivery.
- `TeamPublication` pairs `commit` with `publishedAt`. A publication without that pair requires a failure. A later failure can coexist with an earlier published commit.
- `teamProjectSchema` checks the configuration that produces a `TeamProject`. A project must configure at least one check or set `establishChecks: true` with an empty checks array. Only a project with configured checks may specify `mainCheck`.

#### Report boundaries

- `permissionDecisionReportSchema` discriminates on the `PermissionDecisionReport` verdict. Only `request-evidence` accepts `requestedPaths` and requires one to eight paths. Both `approve-once` and `escalate` forbid the field.
- `deliveryReconciliationReportSchema` discriminates on the `DeliveryReconciliationReport` disposition. A `no-publication` report excludes both `remoteHeadCommit` and `pullRequestUrl`. An `owned-branch` report requires `remoteHeadCommit` and excludes `pullRequestUrl`. A `pull-request` report requires both.
- `TeamReportEnvelope.report` uses `LiveTeamReport`. Its forbidden fields use `?: never` so TypeScript also rejects incompatible values in existing variables. Both `teamReportSchema` and `teamReportEnvelopeSchema` embed the two report unions. MCP publishes their required fields through `teamReportToolInputSchema` in `tools/list`. The worker checks the envelope and the assignment before it journals the report. It accepts only an identical retry after it records the receipt.
- `team-launcher.ts` reads journal entries with `recordedTeamReportEnvelopeSchema`. Its `recordedTeamReportSchema` accepts earlier delivery reports that lack a remote head or pull request URL. The team and mission report clients require recommendations on new questions through `teamReportSchema` and `missionReportSchema`. The worker accepts older questions without recommendations through `teamReportEnvelopeSchema` and `missionReportEnvelopeSchema`. The recorded schemas preserve those questions on replay.

#### Missions and decisions

- `missionLineupSchema` requires a strong Claude Code or Antigravity coordinator and a strong reviewer. `MissionLineup` and `missionCoordinatorLaunch` restrict the coordinator provider at compile time.
- `TeamDecision` and `MissionDecision` store optional answer fields. The services record the answer, time and actor when they answer a question. Connector answers retain their source. For a forwarded question, `MissionService` checks that the named subtask exists and that the child decision is open.
- `MissionService` tracks each `MissionSubtask` from its queued state. A launch assigns the child team ID. A subtask can block before launch or after its child team starts. A cancelled subtask can retain final evidence and a stored usage rollup.
- `MissionFollowUp` forbids `settledAt` on open entries and requires it on fired or cancelled entries. `Mission.followUps` uses `RecordedMissionFollowUp[]` so older settled entries can lack a timestamp. `trimFollowUps` sorts missing timestamps first and never substitutes `dueAt`.
- Every `BoardItem` has a canonical `groupId`. Only mission rows can carry `stopReason` and `subtasks`. `missionBoard` omits both keys on team and goal rows.

#### Goals

- `createGoalSchema` rejects a standing goal with an explicit `maxRuns`. It remains a Zod object so routine inputs can reuse its shape and `parseCreateGoal` can insert the finite goal default in fingerprint order.
- `GoalOutcomeInput` and `goalOutcomeSchema` allow `continue: true` only with `result: "not-achieved"` and a `verdictId`. All other submissions omit `continue`. Section 2 gives the key order for receipt replay.
- `GoalCycle` records finish time separately from settlement. Planning can start with an empty base commit. A finite cycle can finish without a classification. `GoalService` sets `class: "failed"`, without `settledAt`, on a finite cycle whose failure it counted before the goal went on. When `GoalService` settles a standing cycle, it sets both `class` and `settledAt` even if the cycle lacks `finishedAt`.
- `GoalCycleUsage` allows totals with a stored rollup or legacy totals alone. A stored rollup can omit `partialMembers`. Legacy totals can omit `pricing.catalog` or carry `incomplete`. `snapshotRollup` supplies zero for a missing catalog count when it converts legacy totals.

#### Sessions and worker requests

- `sessionHeadlessSchema` checks `SessionHeadless`. A served channel forbids a reason and an unserved channel requires one. `HeadlessChannelWorker` publishes a `PermissionChannelView` with the service flag, an optional notice and waiting details only while a request awaits an answer.
- `sessionRuntimeSchema` checks `SessionRuntime`. Only `pty` permits `nativeUi`. Both `cmux` and `sprite` exclude it. A Sprite session requires cloud placement.
- `ExecutionState` couples location and state. An online cloud session requires `cloudReady: true` and excludes a reason. A paused cloud session requires `cloudReady: false` and a reason. Only cloud sessions permit `reconciliation: "available"`. At the checkpoint boundary, `validateWorkspaceManifest` accepts timestamps with time zone offsets and rejects dates that fail `Number.isFinite(Date.parse(value))`.
- `TeamAnswerWorkerRequest` and `teamAnswerWorkerRequestSchema` exclude mission coordinators from target assignments. A reviewer supplies `coordinatorMemberId` without a choice or text. A permission agent supplies `accept` or `reject` without a coordinator ID. Only rejection permits sanitized text. The worker also checks that `targetSessionId` matches the session.
- `WorkerRequest` includes `WorkerWorkspaceExportRequestState` and `WorkerControlRequestState` directly. The worker refuses unknown workspace methods as `unsupported`. It applies `workerWorkspaceExportRequestSchema` before calling `hybrid.control`. A `sync/blob` request requires a lowercase 64-digit hexadecimal SHA-256 hash. A `sync/export` request forbids a hash.
- The remote `TerminalInput` type and the client's `control` overloads allow `takeover: true` only for `claim`. Every `TerminalControlAction` accepts `takeover: false`. The HTTP handler uses `httpControlRequestSchema` and the WebSocket handler uses `terminalInputSchema`. Both reject `takeover: true` on `renew` and `release`. They use `normalizeControlRequest` to strip redundant `takeover: false` on those actions.
- A renewal or release without a lease returns `control-lost` without changing the lease. HTTP returns 409 after checking session existence. The cmux handler uses `cmux.requireStored` for that check. WebSocket sends a refusal frame and keeps the socket open. The worker uses `normalizeWorkerControlRequest` to strip only redundant `takeover: false` values. It preserves the legacy missing-lease refusal and uses `workerControlRequestSchema` to reject empty lease IDs and unexpected fields.

### 2. Fingerprint Key Ordering and Digest Stability

- **Parsed key order is part of request, outcome receipt, and lineup digests**:
  - `goalOutcomeSchema` emits `result` before `summary` and `evidence` (`requestId`, `revision`, `result`, `summary`, `evidence`, `verdictId`, `continue`) in every union branch so `GoalService.admit` and `replay` produce identical sealed receipt hashes across upgrades.
  - `teamModelProfileSchema` preserves legacy key order (`id`, `label`, `provider`, `model`, `effort`/`variant`, `tier`, `dataUse`, `limitFallback`) because session request fingerprints hash serialized parsed profiles.
  - `teamLineupSchema` keeps `judge` as the final key because lineup fingerprints depend on the parsed object's key order. `judge` is excluded from `lineupProfiles`, routing, trials, and fallback chains, and cannot declare `limitFallback`.
  - `parseCreateGoal` inserts `defaultMaxRuns` (`3`) for finite goals omitting `maxRuns` in `createGoalSchema.shape` key order so creation fingerprints and records match earlier schema-defaulted records while standing goals refuse an explicit `maxRuns`.
- **No-default optional config keys preserve existing authority digests**:
  - On `teamProjectSchema`, `features`, `routing`, `objective`, and `mainCheck` intentionally have no defaults so unset keys leave routine approval and authority digests unchanged. `features` is private (read at acceptance, never sent to members). `objective.intentCheck` overrides the mode default.
  - On `Config`, `teams.outcomes` and `eval` stay outside the routine approval digest because they do not alter routine work; `teams.blackboard` pins into new runs and stays inside the routine approval digest.
- **Record digest and register byte budgets (`team-types.ts`)**:
  - `recordDigestSchema` requires `c0` first (once) with empty `statement` (`""`) because `c0`'s text lives in `TeamGoalContext.successCriteria`. `derived: true` marks intent-check-derived criteria.
  - `recordDigestBytes` counts `{ version, criteria }` only (`<= 6 KiB`), leaving `register` (`registerDigestSchema`) its own independent `6 KiB` budget (`RECORD_REGISTER_BYTES`) containing intent-check and owner assumptions plus open questions; member prose never enters the register digest.
  - `packages/host/src/schema-primitives.ts` owns the zero-local-dependency leaf primitives (`ID_RE`, `ownedPathSchema` / `ownedPathSchemaFor`, `isScopedPath`, `teamCommandSchema`, `criteriaRowSchema` / `criteriaRowsSchema` / `criteriaRowsText`, and `SHARED_INPUT_LIMITS`), imported across `team-types.ts`, `team-state-schemas.ts`, `team-prompts.ts`, `eval-config.ts`, `verdict-types.ts`, `goal-types.ts`, `objective-types.ts`, and `objective-input.ts` with no circular imports.

### 3. Honesty, Authority, and Client Redaction Boundaries

- **Agent claims are never host verification**:
  - `TeamStatus` `"merged"`, `TeamRun.deliveryReceipt`, `TeamRun.pullRequest`, `TeamTaskPlan.criterionRefs`, `TeamRun.recovery`, `TeamRun.deliveryRecovery`, `BlockerEvidence`, `MissionReport` `"follow-up"` (`MissionFollowUp.state === "fired"` wakes the coordinator without recording an outcome), `missionNoteSchema` (stored only, never host fact), and `GoalCycle.assessment` (provisional) are agent claims or scheduling records, never independent host verification or satisfaction receipts.
  - `hostClosedBlockedReason` names the host and elapsed `blockedHours` and never claims task completion.
  - `TeamPermissionDecision.purpose === "diagnose"` may request evidence but can never answer a provider prompt; `TeamPermissionRecoveryState` records bounded diagnostics and never confers permission authority; `TeamPermissionRecoveryRequest.expansion` is persisted before sending `Ctrl+A` so an unresolved `"intent"` is never replayed after restart.
  - `GithubReviewSource` (`kind: "github-review"`) represents only the configured `github.reviewFeedback.ownerLogin`'s review on the run's PR as owner direction (never approval); `ownerSteering` treats direct owner input and `github-review` as owner steering while connector and coordinator inputs remain delegated agent direction. `inputSourceLabel` and `decisionAnswerLabel` preserve provenance without upgrading agent input to owner authority.
  - `decisionAuthorityQuestion` prints only intent question IDs (`intentQuestions`) rather than checker prose on authority surfaces (R2).
- **Host-owned fields and client-view redaction**:
  - `Session.purpose` (contract C8, set only via `createTeamSession` and immutable), `Session.configId` (contract C7 lowercase SHA-256), `Session.team`, `Session.workspaceTrusted`, `Session.generatedTitle`, `Session.archivedAt`, `Session.headless`, `Project.autonomy` (set only by `RepoEnrollmentService`), `MissionSubtask.teamStatus`, and `TeamMember.permissionBlocked` are host-owned. `Session.projectRoot` is the canonical checkout at creation and is never inferred from Linear.
  - `TeamPermissionAgentDecision` carries host fields only; model notes remain in the permission journal and never reach runs, agents, or clients.
  - `TeamCheck.scan` is persisted on failed/interrupted checks for repair feedback and stripped from client views; passed checks store no scan.
  - `TeamRun.replay` is set once by `createForReplay` and stripped from `TeamView`. `TeamMember` strips `prompt`, `contextFeedback`, `nativeSessionId`, `continuation`, `turns`, `pendingFeedback`, and `goalCriteriaPlan` in `TeamView`. `TaskRouting` is disclosed in `TeamView` and never shown in member prompts or context. `withoutCriteria` strips `TeamGoalContext.criteria` for non-PM members.
  - Computed-on-read fields (`TeamMember.usage`, `Mission.usage`, `ProductGoal.usage`, `ProductGoal.nextCycleAt`, `Mission.clockStoppedAt` view-only stopped-clock marker, `TeamView.providerLimits`) are never stored.
  - `WorkerState.workerPid` is written to sealed status only (surfaced when a worker did not answer); `TeamView.pendingOperation.processes` reports only bounded categories (`"running" | "in-use" | "ended" | "unknown"`), never raw PIDs; `TeamView.leftoverProcesses` (`TeamLeftoverProcesses`) is `{ since, state: "unchecked" }` or `{ since, state: "running" | "in-use" | "unknown", checkedAt }`, never PIDs or paths.
  - `Config.linear.apiKeyFile` is host-only and never copied into provider env or prompts; `Config.source.remoteOverrides` is test-only and refused on cloud hosts; `Config.jev.sessionReadings === false` restricts Jev to intake routing without sending session text; `Config.teams.memberTraces` enables Codex native traces only when both caps are configured.
- **Worker IPC authority boundaries (`types.ts`)**:
  - `WorkerRequest` `input.force` is terminal-only (types over open dialogs). `answer.missionManaged` is host-only for owner-authorized answers on mission-managed sessions. `team-answer`, `team-permission-expand`, and `session-permission-answer` are host-only over the private worker socket; reject `text` carries only the host's fixed reject notice when the one-shot reject option accepts text.

### 4. Routing, Retention, Pinning, and Legacy Compatibility Invariants

- **Permissions and routing pinning (`team-types.ts`)**:
  - `currentPermissions` upgrades enrollments saved with `LEGACY_DEFAULT_PERMISSION_SCOPES` to `DEFAULT_PERMISSION_SCOPE` (and legacy default limit `10` to `DEFAULT_PERMISSION_LIMIT = 25`), preserving owner-customized scopes or lower limits.
  - `fixedRuleFailure` checks contributor profiles (Rule 1 unless `allowContributor`) before reviewer-model overlap (Rule 2). `autoPinned` remains true even after `routingRevokedAt` (keeping fixed rules active); `autoRouted` and `hostSelects` require `routingRevokedAt === undefined`. `scoutCandidates` treats profiles without `tier` as light. `coversPoint` requires `algorithmVersion >= POINTS_ALGORITHM_VERSION` and at least one candidate (excluding `ownProfileId` for `"escalation"`). `resolveLimitFallback` walks at most two `limitFallback` hops skipping limited or ineligible targets.
  - `reportRefusal` checks `PLAN_VERIFICATION_REFUSAL` before `PROFILE_REQUIRED_REFUSAL`. `memberLimit` resolves `(run.goal ?? run.handoff)?.maxMembers ?? 60` and adds `readMemberAttempts(run)`, so scouts of a read request do not use up the run's member limit.
  - `TeamRun` pins `lineup` (immutable model choices without credentials), `autonomy`, `intentCheck`, `register`, `verdicts`, `permissions`, `establishChecks`, `delivery`, `routing`, `blackboard`, and `requestSource` at creation; `deliveryRecoveryAttempts` stays cumulative across steers; `reviewFeedback` retains the newest 20 owner reviews without review text; `changes` bounds changed files to 400 and `TeamTask.changedPaths` bounds task paths to 200. `Stored.goalPlanCorrectionRevision` (`teams.ts`) tracks the revision that already consumed its single task-to-criterion link correction.
- **Retention and standing-goal lifecycle (`team-types.ts`, `mission-types.ts`, `goal-types.ts`)**:
  - `teamRetentionSchema` governs clone lifetime (`finishedMinutes` waits for live owning goal/mission/handoff; `cancelledMinutes` deletes clones and record whole; `blockedHours` closes as cancelled after clone removal; `memberMinutes` retains integrated clones for recovery briefs). Records and events outlive workspaces.
  - `Mission` pins `groupName` and `repoProjectIds` at creation; `mode: "answer"` makes a mission read-only with no subtasks; `stopReason: "deadline"` holds paused subteams with kept workspaces for owner extension; `followUps` keeps open entries plus the 10 most recently settled; `BoardAttempt.superseded` marks older blocked/cancelled attempts foldable behind a newer attempt.
  - `ProductGoal` keeps the newest 50 cycles plus the latest reviewed cycle and the best cycle that the next one can start from, folding older cycles into `cycleTotals`, `foldedUsage`, and `foldedMembers`. Legacy records omitting `ceilingAt`, `autonomy`, `blockedAt`, `stopReason`, `TeamMember.provider`, `TeamRun.parallelismCeiling`, `TeamRun.blockCode`, `TeamRun.pullRequest.branch`, `TeamDecision.answerMode`, `TeamPermissionDecision.purpose`, `Session.codeMode`, `Project.source` (absent means `"laptop"`), or question `recommendation` (`recordedTeamReportSchema` / `recordedMissionReportSchema`) remain readable.
  - `createTeamSchema.parallelism` remains accepted as a legacy request field while the project manager selects runtime capacity after planning. `MissionSubtaskPlan` enforces solo ceiling `1` and team scaling up to `4`.

## Consequences

`team-types.ts` re-exports the team state types, the pending operation builder and the report validators from `team-state-schemas.ts`. Callers use the domain types directly. A change to a stored record must account for older data in the service that reads it. The mission reload test exercises that compatibility through cancellation and a second load.

`tests/orchestration-state-types.test.ts` and `tests/orchestration-wire-contracts.test.ts` cover the live parsers and use `@ts-expect-error` to check impossible assignments. `tsconfig.type-tests.json` includes both files. The root `npm run typecheck` and `npm run check` commands fail if a negative example stops producing a type error. The board tests check the rows that `missionBoard` returns.

The repository checks file size with `scripts/check-file-size.mjs` and prohibits prose comments in these TypeScript files through `scripts/check-comments.mjs`. This ADR records the reasons for the contracts.
