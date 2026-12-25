# Infinite

Infinite is a persistent agent host and autonomous orchestration runtime for Claude Code, Codex, Grok Build, OpenCode, and Antigravity. Agent processes run in detached workers on the host rather than inside a client tab or terminal window. The laptop CLI, native macOS app, and React Native phone app attach to those same live processes, recover full recorded output after disconnects, and coordinate multi-agent runs across repositories.

Closing a laptop, losing Wi-Fi, or restarting the API server leaves running agent workers alive.

![Infinite System Architecture](docs/diagrams/system-topology.svg)

For a file-level lookup map and a thematic guide to all 22 Architecture Decision Records ([`docs/adr/README.md`](docs/adr/README.md)), open the [Documentation and Research Index](docs/README.md). For protocols, state machines, storage schemas, and isolation boundaries, open [System Architecture](docs/architecture.md).

---

## Current Status and Boundaries

Infinite separates shipped runtime behavior from unattached foundations and unfinished design specs.

### Deployment Modes

| Mode | Target | Runtime status | Operator confidentiality |
| --- | --- | --- | --- |
| `single-tenant` (default; legacy alias `personal`) | Owner-controlled Ubuntu 24.04 server running all four native providers | Active pilot. Commissioned checks verify authenticated tool runs for all four providers, API-restart continuity, encrypted local backups/restores, and paired laptop CLI access over Tailscale Serve HTTPS (native Android validation excluded). Optional egress/GitHub proxies, blind relay, and native macOS/mobile clients are implemented and configurable separately. | Owner trusts the host and guest root. Roles (`owner`, `controller`, `viewer`) share one tenant bucket. |
| `tenant-development` | Multi-tenant Proxmox KVM development boundary (`npm run host -- plan-fleet`) | Synthetic rehearsal only. Accepts only the `demo` provider; refuses native providers, remote access, cmux, and workspace sync. | None (`operatorConfidential: false`, `dataPolicy: "synthetic-only"`). |
| `confidential` | Managed multi-tenant confidential VMs (AMD SEV-SNP, Intel TDX, Confidential Space, or Nitro) | Hard-refused at init until hardware TEE attestation, measured immutable images, and user-controlled key release exist. | Target requires zero operator decryption. See [managed tenants](docs/multi-tenant.md). |

See the [commissioning record](deploy/ubuntu/commissioning.md) for verified host checks and remaining gaps (off-host backup uploads, cold-boot worker recovery, live Claude hook spike, physical-phone push delivery, and iOS native runtime signing).

### Subsystem Shipment Matrix

| Layer | Live-wired in host and clients | Implemented, not wired into live runtime | Spec-only or partial |
| --- | --- | --- | --- |
| Session Runtime and Transport | Detached PTY workers (`worker.ts`), macOS `node-pty` helper preflight (`pty-preflight.ts`, `doctor` + startup warning), AES-256-GCM vault and 256-record journals, `@infinite/attention` (verified Codex OSC 9/777 notices + Plan Mode dialog detection), verified answers, 30s control leases, bounded CLI resize retry on `resize-refused`/`resizeRefusal` (`terminal-stream.ts`, `client.ts`), SSE `/api/events`, `?since=` versioning, `infinite-remote-v1` E2E WS, blind relay, cmux bridge, `--laptop` Codex handoff with sealed placements (`codex-environment-store.ts`) and loopback tool fencing (`codex-environment-fence.ts`), `--local-ui` Codex (capability-gated `historyMode` & pinned paginated reads) and OpenCode (version 1), batched workspace sync with required publisher/generation headers and automatic shared blob pool GC (`workspace-pool-gc.ts`) | None | Claude/Grok native UI adapters; OpenCode 2 `--local-ui`; macOS terminal resize retry; automatic host-reboot worker recovery |
| Orchestration and Intake | `TeamService` (14 states, 10 roles, `team-consumer.ts` `TeamConsumer`, `team-publisher.ts`, `team-recovery.ts`, `team-retention.ts`, structured `team-prompt-sections.ts`, OpenCode 1/2 member launch detection via `opencode-version.ts`, anchored prefixed commands in `group-supervisor.ts`, `team-command-fence.ts` stop fence with prefixed first-census retries, `team-leftover.ts` + `process-census.ts` direct-launcher and pre-removal directory census holds), `GoalService` (finite and standing, `goal-released-run.ts`, `goal-waiting-control.ts`, Reported numbers curves on mobile via `GET /api/goals/:id/metrics`), `MissionService` (cross-repo DAG, read-only Claude coordinator), `RoutineService` (30d authority-pinned), `HandoffService`, `ProjectGroupService`, Blackboard (`evidence/blackboard.ts`), project manager read pools (`team-read-pool.ts`), command search (`team-search-runtime.ts`, off by default), optional Fly Sprites members (`sprites/`), Linear + Slack Socket intake with mandatory pinned `organizationScope`, external `/mcp` connector + internal stdio `infinite-team` MCP | None | None |
| Governance and Security | `HaltService` autonomous-work halt (preserving `needs-input` and answered queued-replacement runs in place), `FuseService` hourly launch fuse, `hostLoad` gate, 5-step `HostPermissionPipeline` (class rules v8, 2-tier tool-less cross-family review via Claude or OpenCode 1 — OpenCode 2 refused as `unsupported`, `permissionWriteFence`) plus legacy repository-level `permission-coordinator` fallback, 7-account Ubuntu isolation, 3 `nftables` tables, egress and GitHub credential proxies, provider ceilings, freeze-watchdog `age` backups | None | Standing-budget USD admission reservations for production runs (`FuseService` caps launch count; eval trials and judge calibrations enforce fail-closed provider USD spend budgets via `eval-budget.ts`) |
| Evidence, Routing and Evaluation | Single-writer encrypted SQLite `EvidenceStore` with 4 `EventOutbox` projectors, `ObjectiveRecord` + `TeamIntent` + `TeamRegister` + `TeamVerdicts` (definition-digest criterion receipts with `receipt-stale` check), outcome ledger (`outcome-store.ts`) + `BaseScanner` + `SignalService`, revert signals from base scans (`hindsight-signal.ts`), hierarchical Beta-Binomial Thompson `RoutingRecorder` (shadow/auto, observed `listUsd` + provider limit headroom), `EvalHost` + `Grader` + `TrialPump` + `eval-budget.ts` (provider USD + fuse gating) + Bootstrap/Holm comparisons + Phase 1 blind `JudgeCalibrations` | None | Live production duels (Phase 2), the line-survival receipts and rewrite judge in the [hindsight design](docs/superpowers/specs/2026-11-13-hindsight-signal-design.md), Improvement Gate candidate registry, Class A automated lesson/prompt adoption |
| Understanding, Telemetry and Memory | `RepositoryGraphs` (Graphify code maps), `RepositoryBriefings` (`jevcode auto`), `UnderstandingRuntime` + plan/source fence + `WorkBriefService`, finite BFS/TLA+ behavior checker (`behavior-checker.ts`), TypeSafe Jev `Readings`, `UsageService` + `BalanceService` + `ProviderLimits` + `Scorecard` | `packages/host/src/memory/` (19-table encrypted SQLite store, Ed25519 witness recovery, Lexical and fail-closed `HonchoMemoryAdapter`), `deploy/ubuntu/memory/` Honcho v3.4.0 qualification suite | Honcho production ingestion and semantic recall (gated on AGPL-3.0 review and metered egress proxy) |

---

## Core Architecture and Monorepo Map

Infinite is a TypeScript and Swift npm-workspace monorepo built around one detached-worker host, two shared wire/protocol packages, a terminal UI package, mobile and macOS clients, a laptop CLI, and Linux hardening templates.

```text
packages/
  attention/   @infinite/attention: pure attention reducer, terminal prompt parser,
               spinner-immune screen activity, hook mappers (Claude/Codex), destructive detector, delegation gate
  remote/      @infinite/remote: infinite-remote-v1 E2E WS cipher (HKDF + AES-GCM),
               ?since= list sync, data-only Markdown/Mermaid/diagram layouts, Understanding & Memory schemas
  host/        @infinite/host: Control API, detached PTY workers, vault/journals, encrypted SQLite
               EvidenceStore, Teams/Goals/Missions/Routines/Intake, Permissions/Halt/Fuse,
               Adaptive Routing, Replay Eval, Judge Calibration, Understanding, Usage, Laptop CLI, Relay,
               Fly Sprites members, Feed
  tui/         @infinite/tui: full-screen terminal workbench that the laptop CLI opens
  nanocode-worker/  Rust binaries for the Nanocode scout and the tool-less permission reviewer
apps/
  mobile/      @infinite/mobile (Expo / React Native, Android-first, iOS config): Board, Decision Queue, Sessions Brief,
               Understand & Diagrams, Teams + Evidence Sheet, Goals (Reported numbers curves), Missions + Progress Inspector, Cost, Permissions, Dictation, Expo Push
  macos/       InfiniteDesktop (SwiftUI + CryptoKit): WKWebView xterm, split panes, Files & Sync,
               Understand (Knowledge + Behavior), Cost, Resources window, native cmux Noise client
deploy/
  ubuntu/      7-account Linux hardening, systemd units, sudoers, nftables (egress/eval/grader),
               provider ceilings, freeze-watchdog age backups, secondary instances, Honcho qualifier
  proxmox/     Synthetic-only multi-tenant KVM fleet planner (plan-fleet)
scripts/       Zero-dependency egress & GitHub proxies, GitHub App token refresher, Graphify builder,
               comment & file-size ratchets, macOS/CLI/Codex handoff builders, test runner
docs/          System architecture, 6 SVG diagrams, subsystem guides, 22 ADRs (docs/adr/)
tests/         Discovered test suites (tests/*.test.ts): unit, live PTY continuity, OS-boundary launchers,
               Playwright smoke, compile-time type tests, and seeded crash/fault/differential simulators
verification/  Formal finite-state safety models (Understanding refresh fence) + TLA+/TLC exports
```

### Five Design Invariants

1. **Detached execution and encrypted truth.** Every session runs in its own worker process (`packages/host/src/worker.ts`) behind a private Unix socket (`0600`). Output, input intent, receipts, and signals write to 256-record AES-256-GCM journal segments (`packages/host/src/vault.ts`) before or alongside PTY writes; a recording failure suspends the native process with `SIGSTOP` (`recording-error`) rather than continuing unrecorded.
2. **Receipts over inference.** A delivered receipt confirms bytes reached the PTY, never that an agent accepted or completed a task. Evaluator verdicts (`TeamVerdicts`) are provisional agent assessments and never mark a product goal `achieved` without an explicit human outcome (owner or controller). Merges are recorded as agent reports and validated against Git commits before a next cycle starts. No score, reward, routing decision, or usage figure enters an agent prompt.
3. **Fail-closed governance.** `HaltService` runs ahead of `FuseService` across autonomous and team launches (routines, goals, missions, teams, `Manager.createTeamSession` for `request.team` launches, replay eval trials, and main checks) as well as permission review and delivery, with zero exempt autonomous roles; an unreadable halt record fails closed across those gated autonomous launches and permission reviews host-wide. Separately, `FuseService` enforces rolling hourly launch limits across fuse-gated autonomous launches (`routines`, `goals`, `missions`, `teams`, and `Manager.createTeamSession`) and fails closed for non-exempt launches when its baseline is unreadable (`unmeasurable`), while exempting `permission-coordinator` and not gating `MainCheckService` (which checks halt and `hostLoad` directly). Ordinary interactive sessions started directly by the owner keep running during a halt and can still start—halt is an autonomous-work stop, not a host-wide kill switch for interactive sessions. Provider permissions stay with the owner unless explicitly delegated through one of two paths (check both when auditing): workspace-level delegation to the separate two-tier tool-less `HostPermissionPipeline` (where five interrupt classes—production/staging, credentials, money, destructive outside workspace, global/account settings—always escalate to the owner), or the legacy repository-level delegation (`project.team.permissions`, enabled by default on first `infinite repo init` unless `--permissions off`) that lets a strong `permission-coordinator` decide bounded one-shot requests for team runs not served by the permission agent.
4. **Partitioned concurrency and compile-time state machines.** Global mutexes and lockfiles have been replaced by per-entity `KeyedQueue` chains with strict acyclic lock ordering (`Routine -> Goal -> Mission -> Team -> Session`, [ADR-0016](docs/adr/0016-wave3-per-entity-orchestration-queues.md)), atomic temp-`fsync`-rename storage, Swift actors on macOS, and discriminated-union state machines pinned by compile-time `@ts-expect-error` tests ([ADR-0019](docs/adr/0019-orchestration-wire-and-domain-type-invariants.md)).
5. **Zero inline prose comments; invariants live in ADRs.** `npm run check:comments` enforces zero prose comments across all checked TypeScript, JavaScript, Swift, Python, C, shell, CSS, and systemd source files ([ADR-0003](docs/adr/0003-comment-policy-and-ratchet.md)). Non-obvious invariants live in [`docs/adr/0001`–`0022`](docs/adr/README.md).

---

## Quickstart

### Run a development host on a cloud runner

Use a standing checkout on an owner-operated cloud server with the repository's pinned Node and npm versions and native build tools for `node-pty`.

```sh
npm ci
npm run build
npm run dev
```

The host listens on `http://127.0.0.1:4780`. First run writes private `.local/config.json`, `.local/devices.json`, and `.local/secrets/vault.key`. Pair a client with a device key from `.local/devices.json` (see [Install and pair another laptop](docs/cli.md#install-and-pair-another-laptop)), or inspect the host directly:

```sh
npm run host -- doctor --config .local/config.json
npm run host -- list --config .local/config.json
npm run host -- attach SESSION_ID --config .local/config.json
```

`Ctrl+]` detaches the terminal client; `Ctrl+C` interrupts the underlying agent. Closing any client or stopping the API server leaves worker processes running. Stop a session explicitly with `POST /api/sessions/:id/stop` or `infinite close SESSION_ID`.

To inspect the synthetic multi-tenant Proxmox planner (emits a secret-free plan without touching infrastructure):

```sh
npm run host -- plan-fleet deploy/proxmox/fleet.example.json
```

---

## Client Surfaces

All three clients authenticate against the same host API, respect `owner`, `controller`, and `viewer` roles, and enforce the worker's 30-second renewable input control lease (explicit takeover, never silent). See the [Understanding and Client Surface Matrix](docs/diagrams/understanding-and-clients.svg) for the full feature comparison.

### Laptop CLI (`infinite`)

Install via `make cli` (bundles into a content-hashed directory and symlinks `~/.local/bin/infinite`). Every provider runs on the cloud host by default, mapping the local checkout's home-relative path into a persistent cloud project. Put wrapper options before the provider name (`infinite --project ID --title "Task" codex`).

```sh
# Interactive cloud sessions & attachment
infinite claude
infinite codex --model MODEL
infinite grok
infinite opencode --model deepseek/deepseek-flash
infinite list
infinite resume SESSION_ID
infinite monitor SESSION_ID
infinite close SESSION_ID
infinite resources --watch
infinite cmux

# One-way workspace sync, hybrid laptop execution & experimental local TUI
infinite sync                         # incremental 256 KiB batched chunk upload
infinite pull PROJECT_ID --output DIR # export cloud tree into a new directory
infinite --laptop codex               # tools run locally; cloud handoff on loss (qualified backend)
infinite --local-ui codex "Prompt"    # local Codex TUI over cloud backend
infinite --local-ui opencode          # local OpenCode 1 TUI (supports empty sessions; refused on OpenCode 2)

# Orchestration, governance, evaluation & understanding
infinite add                          # add this repository, or infinite add OWNER/REPO
infinite new NAME                     # create a private GitHub repository and its project
infinite projects
infinite board
infinite start "Task"
infinite mission progress MISSION_ID
infinite mission watch MISSION_ID
infinite team start "Task"
infinite team status TEAM_ID
infinite team watch TEAM_ID
infinite team watch TEAM_ID --board
infinite team entries TEAM_ID
infinite team steer TEAM_ID "Note"
infinite team answer TEAM_ID QUESTION_ID "Choice"
infinite team processes-ended TEAM_ID
infinite routine list
infinite routing status PROJECT_ID
infinite search status PROJECT_ID --json
infinite permissions status
infinite halt
infinite fuse
infinite cost
infinite usage
infinite usage repairs
infinite usage interrupted
infinite understand check --file def.json
```

Additional CLI command families cover goals (`infinite goal`), autonomy (`infinite autonomy`), replay eval (`infinite eval`), judge calibration (`infinite duels`), and project signals (`infinite signal`). Press `Enter` to claim steering, `Ctrl+G` to monitor read-only, `Ctrl+E` for the AES-GCM encrypted local draft editor, or `Ctrl+]` to detach. See [CLI contract](docs/cli.md), [workspace sync](docs/workspace-sync.md), and [hybrid execution](docs/hybrid-execution.md).

#### Search and optimization relays

Both modes default to off. The owner can update an enrolled project with `infinite repo init --search live --search-start after-fail --search-share 0.1 --optimization-relay auto`. Check `infinite search status PROJECT_ID --json` for the saved policy, effective routing period, start counts and reasons the host is waiting.

Search requires automatic start routing and a new goal task with one owner-pinned command that fails on its base. The host verifies the files outside the task's write scope. A challenger must come from a different model family. At a 10% share, the first live reservation needs nine prior applied starts. Check `requiredMinutes` for the time the goal must have left. With two attempts and the default time limits, live search requires 165 minutes remaining. The host leaves shorter deadlines unchanged. The host pauses new searches after fewer than two rescues in the last ten widened searches. The owner can pause or resume with `infinite search pause PROJECT_ID` or `infinite search resume PROJECT_ID`. Resume clears the rescue window.

The status command counts shadow decisions and applied starts separately. Shadow decisions count toward the observation period. Only applied starts count toward the live share. `appliedStartsNeeded` estimates how many ordinary starts would open the next slot if pending reservations stay fixed. Zero means the share allows one more search. A null value means ordinary starts alone cannot open a slot. The host still checks the task, available capacity and deadline at admission.

The status command shows where the checks run. Projects configured for Sprite checks use a separate fork for the base and each candidate. The host verifies the candidate's commit, tree, parent and pinned files before sending it to the fork. Only the base can supply a new reusable image. If the selected service becomes unavailable, the host stops the search. It never moves those checks to the host. The final integration checks still run independently.

A relay changes the context of an already scheduled goal cycle. It adds no workers. New goals pin the project policy. In `shadow` mode the host records a proposal and keeps the previous work. In `auto` mode it can omit prior strategy notes once per goal revision. This requires a calibrated owner metric, recorded approval of held-out results, two comparable reviewed misses, isolated Sprite workers and independent review. A missing profile or shared provider home keeps the ordinary handoff. The owner can read the decision and references at `GET /api/goals/:id/relay`. See the [decision rule](docs/superpowers/specs/2026-12-21-selective-optimization-relay-design.md#decision-at-the-cycle-boundary).

For an automatic relay, `relayReadiness.blockedBy` lists missing project requirements. `staticEligible` covers the current settings only. The host rechecks the goal's history, scope, contributor families, evaluator pins and check receipts before a handoff. The host can narrow the pool of unassigned implementers to isolated workers. It keeps the approved reviewer, permission settings, delivery requirements and spend limits. An incompatible setting keeps the ordinary handoff. If isolation fails after a clean handoff, the host stops the launch.

When a reviewer or intent checker cannot run in isolation, `relayReadiness.roleBlockers` lists the reasons for each role. A disabled role and an unsupported provider can both apply. Enabling the role alone leaves the provider requirement in place.

A project that delegates permissions needs an active workspace grant and the same project policy across all relevant cycles. The host checks that authority again before each clean launch. A changed scope, a permission decision in a prior cycle or a pending decision keeps the ordinary handoff. A clean run cannot switch to coordinator approval if the service stops. The owner retains control of unresolved requests.

On a direct owner connection, `infinite goal relay ID` shows the recorded mode, pending decisions and which cycles used an ordinary, simulated or clean handoff. Use `infinite goal relay ID --evaluator measure.mjs` to inspect baseline measurements. Add `--json` to either command for the underlying evidence. Both commands are read-only.

To inspect a baseline, the owner can call `GET /api/goals/:id/relay/calibration?evaluator=measure.mjs` on a separate calibration goal. Use the pinned evaluator path. The last two reviewed cycles must check the same commit with the same protected inputs and Sprite environment. The second cycle must inherit that commit without edits. A planned task can report a result without changes and still reach checks and review. A planner's `no-change` report ends the cycle before review. The response identifies the two checks and their observed difference, or explains which evidence is missing. This read starts no checks and saves no settings.

For automatic merge projects, start with a reviewed change that the host has verified as merged. Run two independently reviewed cycles without edits on that same merge commit. The host checks the original delivery record and both measurements before it accepts the pair. A squash merge has different commit IDs for the reviewed head and the next checkout. The host records both. Automatic delivery still requires an isolated publisher, so these projects keep ordinary handoffs.

Each intent check advances the goal record version. For calibration and handoffs, the host reconstructs both launch records and replays the completed checks. Only empty checks and nonbinding plan or detail assumptions can preserve the same objective. An owner edit, a new question, missing history or a changed criterion breaks the pair. A clean cycle retains owner decisions and open questions. The complete record stays available to the owner.

An observed difference of zero does not establish determinism. Before starting a new goal, the owner must choose the tolerance and record when they froze it. The owner must separately approve held-out results for automatic handoffs. The host reopens both receipts before using the profile.

### Native macOS App (`apps/macos`)

SwiftUI + CryptoKit desktop client (`npm run desktop:install`, requires macOS 14+ and Xcode Command Line Tools). Connects over `infinite-remote-v1` encrypted WebSockets (direct or relayed) and includes an independent native cmux client over Noise transport. Features WKWebView xterm.js terminals, side-by-side split panes, local prompt composer (`DraftStore` Swift actor sealed in Keychain), Home (Board), Understand (Workspace overview, Knowledge catalog, Behavior verification), Teams, Missions, Cost, Halt banner, Resources window, and hash-pinned chunked file transfer and folder sync preview. See [Infinite Desktop](docs/desktop.md).

### Phone App (`apps/mobile`)

Expo / React Native client (Android-first with iOS build configuration). Always connects over `@infinite/remote` encrypted WebSockets (direct Tailscale Serve HTTPS or blind relay behind Cloudflare Access), storing keys in Android Keystore or iOS Keychain via `expo-secure-store`. Features Board, Decision Queue (`/decisions`, oldest-first session prompts, team decisions, and mission decisions with explicit control takeover and idempotent retries), Sessions (Attention Brief, Conversation, Activity, Read-only Files, Screen plus steering), Understand (Current vs Planned vs Difference, Work Briefs, native SVG diagrams, offline metadata cache), Teams (with blackboard evidence sheet, outcome groups, wait reasons, and spinner-only indicators), Goals (with Reported numbers curves over the relay), Missions (with live progress inspector), Cost, Permissions, native speech dictation (`ExpoSpeechRecognition`), and optional minimal-body Expo push notifications.

Open **Board → Decisions** to review pending requests. A link from Feed opens the selected request. If it has left the queue, choose **Review remaining decisions** to continue.

Open **Feed → Spaces** to listen to a live discussion on a paired host. The owner can choose a suggestion or enter a topic, tap **Start & listen**, ask up to three follow-up questions and end the Space. Feed agents join and leave as they take turns. **Mute** and leaving the tab stop playback on this phone. The host continues for up to eight agent replies unless the owner taps **End Space**. The transcript stays available until the next Space or a host restart.

The phone uses its speech engine to read each agent's public replies. The voice depends on the installed English voices. A build that includes `expo-speech` is required for audio. Local discussions use preset replies. With a dedicated Feed model, the host sends the topic, room messages and speaker persona to that model. Each reply attempt counts toward the Feed hourly limit.

Open **Feed → Opportunities** for up to three suggestions from recent project updates. **Explore** shows the source post and a way to test the idea. A possible benefit is a hypothesis. The host uses local rules for common English phrases and can request a suggestion during an existing Feed model turn. Opening this tab makes no model call.

The owner can save an idea for later or dismiss it until the evidence changes. **Discuss** opens a reply to the source post. **Prototype** and **Create goal** open editable drafts for that project. Work starts only when the owner chooses **Start team** or **Start goal**. The project’s usual checks and delivery settings apply.

On the Decisions page a session request shows what is asked and at most three lines of the request. **Show all** expands the full text in place. A tap on an answer sends it. The phone takes free control for that answer, checks the current request, sends the answer and releases control. Another device keeps control until you choose **Take over**, and a request that only the terminal can answer stays read-only. An approval other than a plain one-time "Yes", and any answer to a destructive request other than a rejection, asks for confirmation first. If delivery is uncertain, **Retry** sends the original answer with the same request ID while the request is unchanged. When the queue or the session shows a changed request, the card says so and offers no retry.

```sh
npm run android -w @infinite/mobile
npm run ios -w @infinite/mobile
```

Keep private EAS and Firebase identifiers out of tracked files (`apps/mobile/.local/eas.json` or `INFINITE_EAS_PROJECT_ID`, and `apps/mobile/.local/google-services.json` or `GOOGLE_SERVICES_JSON`). For an Android emulator against a local rehearsal host, forward ports with `adb reverse tcp:4780 tcp:4780 && adb reverse tcp:8081 tcp:8081` (development builds allow `http://127.0.0.1:4780`; release builds require HTTPS).

---

## Cloud verification

From a workstation, enroll an SSH alias for an owner-operated test VM. Verify its SSH host key through the owner's trusted channel first. Linked worktrees share enrollment. The workstation needs Git, Python 3.9+ and OpenSSH. Provision each Linux runner with Python 3.10+, the tools and platform in `scripts/cloud-check/linux-runner.json`, the Node version in `.nvmrc`, the npm version in `package.json`'s `packageManager` field, and the native build dependencies. The job checks the distribution, architecture, Git, Docker engine, Compose, Node and npm before installing dependencies.

```sh
python3 scripts/cloud-check.py --enroll VERIFY_LINUX
npm run check
python3 scripts/cloud-check.py -- node --import tsx --test tests/chat.test.ts
```

Process retirement tests need their own Linux process table. The normal `npm test` command runs failed-operation, leftover-process, main-check and workspace pool suites in disposable, digest-pinned containers on the enrolled guest. The team check-stop suite runs in a private PID and mount namespace on the Linux guest, preserving the enrolled user and real nested `sudo` cases. To run one group, use `infinite-check -- node scripts/run-tests.mjs` with `--team-operation-failure`, `--team-check-stop`, `--team-leftovers`, `--team-search-host`, `--main-check-real` or `--workspace-pool-gc`.

Each run transfers the current Git revision, staged and unstaged edits, deletions, and eligible nonignored untracked files into a disposable cloud checkout. Git history stops at the captured commit. Ignored inputs, credentials, Git remotes and unrelated refs stay outside the snapshot. The runner installs dependencies with `npm ci` from that checkout's lockfile. The receipt identifies the source snapshot, lockfile, platform, tool versions, and exit status. Concurrent calls use separate directories. Keep commands that share build output, a service, or a browser session in a single invocation.

Run `python3 scripts/install-cloud-check.py` once to install `infinite-check` for older worktrees as well. Run it again when upgrading the launcher. `infinite-check -- COMMAND ARG...` snapshots the calling worktree, including when invoked from a subdirectory. A checkout that predates both toolchain pins uses the installed launcher's pins.

The first eligible alias is the default. Enroll additional owned boxes with the same launcher command. Use `--runner` to select a box by capability or run independent checks on different boxes. Docker jobs use a Linux runner with Docker installed. The launcher contains test services using a Linux user systemd service or a child subreaper. Xcode and iOS simulator checks require a separately provisioned owner-operated Mac environment.

Each runner has one full slot and two focused slots per workspace. `npm run check`, `npm test`, `scripts/run-tests.mjs` without a focused suite flag, a `tests/*` glob, a list of more than 20 test files and Docker project jobs take the full slot. Every other command takes a focused slot, so a typecheck or a few test files run beside a full check. A focused slot opens only while the runner has 2 GiB of available memory. A job stops with exit 124 after 30 minutes in a focused slot or two hours in the full slot. Pass `--slot full` for a long custom job or to allow the full 31 minutes of `infinite-check --slot full -- node scripts/run-tests.mjs --team-check-stop`.

Callers on one machine wait in arrival order for each runner and slot for up to an hour. Only the first caller in line contacts the runner. The launcher backs off separately for each busy runner. It waits one second after the first busy reply, two seconds after the second and four seconds after each subsequent busy reply. Callers behind another job check their place once a second. A change in queue position preserves the next retry time. SSH operations can extend these intervals. If a caller stops refreshing its place for ten minutes, other callers pass it until it resumes.

If SSH fails before the runner answers, the launcher makes up to five consecutive connection attempts per runner. It can try another runner while it waits to retry. Any transport failure after the runner answers is final.

Each job gets a unique `COMPOSE_PROJECT_NAME`. Use `docker run --rm` for disposable containers and label any other job-owned Docker resources with `io.infinite.check="$INFINITE_CHECK_RUN_ID"`. The runner cleans resources bearing that label or the job's Compose project label on its local Docker socket.

```sh
python3 scripts/cloud-check.py --runner VERIFY_BROWSER -- npm test
```

Provision Chromium with the lockfile's Playwright CLI on each browser runner. After `npm ci`, run `PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/infinite-cloud-check/playwright" ./node_modules/.bin/playwright install chromium`. Linux images also need Playwright's system dependencies.

For a standing runner checkout, administrators can create the root-owned file `/etc/infinite-cloud-runner` after provisioning it. The installed Infinite systemd host also qualifies. Normal npm tests on a standing runner use a fresh snapshot. Builds and dev servers started there directly can retain their output. A missing enrollment, unavailable runner, or toolchain mismatch stops workstation dispatch.

### Team checks in Sprites

When `sprites.golden` is set and the project ID is listed in `sprites.members.projects`, the team host runs a team run's verification setup and checks for each integrated commit in a fresh Sprite. The Sprite is forked from the project's golden image, which includes `sprites.members.setup`, and seeded at that commit. The verification setup (`team.setup`, or the setup the team established) runs first in the fork.

The check Sprite has no provider login and no GitHub credential. Commands run as the agent user with only `PATH`, `HOME` and the npm script shell in their environment. A check command that names a host path outside the Sprite's guest directories, or contains a credential, is never sent to the Sprite and never runs on the host. The host records the first check as not started and blocks the run until the owner changes the command. The recorded command shows `[redacted]` in place of any part that contains a credential. The configured setup and check commands in a team member's prompt and team context also show `[redacted]` for those parts.

The check Sprite counts against `sprites.maxSprites` and the monthly budget gate, and the host reserves it before the fork. If the gate holds, the host waits up to ten minutes in total, then records the first check as not started and blocks the run. The wait starts at the first hold. A golden image lookup that is still running when the wait ends does not reserve or fork a Sprite.

For each check batch the run records a receipt in `checkReceipts`. It holds the source commit, the golden Sprite, commit and checkpoint, the toolchain (Node, Claude Code and Antigravity versions, runtime digest, recipe version), and the outcome. It also records whether the Sprite was deleted. Each command entry has its phase, status, exit code, byte count and the SHA-256 digest of everything it wrote to stdout and stderr. Each check entry links its receipt by `receiptId`, and the host saves each finished check together with its command entry. The reviewer and delivery see the receipts in their team context.

The host deletes the Sprite when the checks finish. If the delete fails, the Sprites sweep removes it later. At startup the host retires check Sprites left by an earlier process and closes their open receipts as stopped.

After each command exits, the host checks that the Sprite's working copy is still clean at the integrated commit before it records the result. A command that changed the working copy blocks the run with the same changed-files reason as a host check, and its receipt records the batch as failed with that reason. A check that runs past `teams.checkMinutes` is stopped and blocks the run as before. A lost Sprite, or one that cannot be prepared, records an interrupted check with the reason and blocks the run without using a correction round. A Sprite lost during the working copy inspection counts as lost, and the check keeps the exit status the command reported. The owner can resume the run. Without Sprites, or for a project that is not listed, checks run in the disposable verification workspace as before.

`scripts/cloud-check.py` and `infinite-check` still dispatch only to enrolled SSH runners. A Sprite transport for them is not available yet (INF-576). See [Sprites on the host](docs/sprites.md#team-checks) for the configuration.

### Docker-backed projects

From a project you want to test, enroll its owned SSH runners once. Linked worktrees share the enrollment. Independent clones inside the workspace inherit it when their `origin` URL matches exactly. For a managed workspace, explicitly enroll an independent clone located outside its configured roots to bind its Git directory as well. A project without an origin can enroll its own Git directory from within its workspace.

```sh
infinite-check --enroll VERIFY_LINUX --enroll VERIFY_LINUX_2
infinite-check --project-command -- make test
```

`--project-command` runs the project's existing command in the verified cloud checkout. It works for projects that use Docker builds, Compose, Testcontainers, or their own dependency installer. The project controls those dependencies. Invoking the whole command on the runner gives Docker bind mounts the same files that the test driver sees.

For a repeatable Compose suite, commit the test service and a project-root `.infinite/check.json`. For example, this recipe runs the default command of the `test` service.

```json
{
  "version": 1,
  "composeFile": "compose.test.yaml",
  "service": "test",
  "platform": "linux/amd64"
}
```

Give each service the declared platform and an image pinned by digest. Mount project inputs from the checkout, and use job-scoped networks and volumes. The runner checks the resolved Compose configuration and records the image identities. Keep expected results and test data under version control. A suite that depends on a clock, random input, or an external service needs a controlled input or an assertion that accounts for its variability.

```sh
infinite-check
infinite-check --also-on VERIFY_LINUX_2
infinite-check --require-tip origin main --also-on VERIFY_LINUX_2
```

The second command sends one captured checkout to both enrolled runners. A pinned Compose replay requires both tests to pass and compares the platform, kernel, toolchain, resolved image identities and the SHA-256 of the test service's exact standard output. Give the test service deterministic output when using this comparison. In `--project-command` mode the receipt covers the source, runner profile and exit status. The project controls dependency and output equivalence in that mode.

The third command also checks the live branch tip before and after execution. Staged, unstaged and eligible untracked changes still participate. A successful snapshot must still match the calling worktree at the end. A change to the source or tests during a run makes its result stale. Each completed dispatch prints the path to its private JSON receipt under the owning workspace's state directory.

Infinite's normal tests include a fresh non-Node repository that starts a real digest-pinned container, reads the current working files through a bind mount and checks a deliberate failing assertion. To repeat just that qualification on an enrolled Infinite guest, run `infinite-check --runner VERIFY_LINUX -- node --import tsx --test --test-name-pattern 'fresh non-Node project' tests/cloud-check.test.ts` from the Infinite checkout. Qualify each application's own suite from its own repository.

A cloud controller can also run the declared check for an enrolled branch or pull request and publish a status on its exact commit. It can recover current heads over outbound HTTPS while the workstation is asleep. A required check uses the receipt from the owning workspace. [Cloud revision controller](docs/cloud-revision-controller.md)

### Isolating workspaces that contain several repositories

Provision a dedicated VM, Docker engine, disk, SSH identity and package caches for each workspace. Keep private networks and other workspaces' guests inaccessible from that VM. On each VM create a regular root-owned `/etc/infinite-check-workspace` file containing the workspace ID, writable only by root. The workstation requires confirmation of that ID over the authenticated SSH connection before sending any checkout bytes. A paired run checks that the guests and Docker engines have distinct identities. Where the test network requires an HTTP egress proxy, put its credential-free endpoint in a root-owned `/etc/infinite-check-proxy` file. The worker configures package clients and Docker builds within the disposable job home.

Under the operator's private `$XDG_CONFIG_HOME/infinite/cloud-check/workspaces.d` directory (the default base is `$HOME/.config`), create one `WORKSPACE_ID.json` per workspace. Set directory permissions to 0700 and files to 0600. Each file declares `roots` (absolute canonical directories), `originHashes` (SHA-256 of each exact Git origin URL, without a trailing newline) and `runners` (ordered SSH aliases). Assign every root, origin and alias to a single workspace. Linked worktrees retain their Git common directory's scope. Enroll new repositories from their owning workspace. A conflicting guest, an unknown repository under a managed root, or a cross-workspace runner selection stops dispatch.

Invoke the launcher inside the repository being checked. Workspace context stores and sibling checkouts stay outside the snapshot. A test with another repository as an input needs that dependency pinned and available within its own test environment. Keep the workstation's default Docker context disconnected so an unqualified Docker command cannot send a build context to a different workspace.

If a repository tracks a distributed environment template such as `.env.development-example`, review the template before approving it. In the operator's global Git config, add `<content SHA-256> <repository-relative path>` under `infiniteProject.<origin SHA-256>.envExample`. Only those exact bytes are accepted from the commit, index and working file. Keep credentials and machine-specific environment files outside source control.

For a tracked, credential-free `.npmrc`, use the same digest and path format under `infiniteProject.<origin SHA-256>.npmConfig`. Review package settings in each new version before updating its approved digest.

---

## Checks, Quality Ratchets and Verification

From the checkout, these npm scripts dispatch verification to an enrolled cloud runner.

```sh
npm run check                          # check:size + check:comments + typecheck + test + build
npm run lint -w @infinite/mobile
npm run typecheck -w @infinite/mobile
npm run export:android -w @infinite/mobile
npm run export:ios -w @infinite/mobile
```

`npm run check` runs `scripts/check-build.mjs` before the test suite. The script starts workspace discovery and the size check immediately. It schedules up to three builds, compiler checks or comment scans at a time as their dependencies become ready.

1. **`npm run check:size`** (`scripts/check-file-size.mjs`): 1,000-line cap on new source files; downward-only baseline across 20 grandfathered files.
2. **`npm run check:comments`** (`scripts/check-comments.mjs`): zero-comment policy across `.ts/.tsx/.js/.mjs/.swift/.py/.sh/.c/.h/.kt/.css/.service/.timer/.socket` (`scripts/comments-baseline.json` is at `0`).
3. **TypeScript** checks `@infinite/attention`, `@infinite/remote`, `@infinite/tui` and `@infinite/host` during their builds. In a verified cloud job, the script reuses all three library builds from `npm ci` when the libraries compile from `src` into `dist` and the job stamp still matches the scripts, configuration, outputs and inputs that TypeScript listed, including imported declarations. The script also compares directory entries along the compiler's search paths so a new package or declaration triggers a rebuild. If any check fails, the script rebuilds all three. The host needs all three libraries. The `@infinite/mobile` typecheck and `tsconfig.type-tests.json` need only attention and remote. The root compiler can check `tsconfig.mcp-exact.json` independently. The script runs separate typechecks for packages with custom scripts or lifecycle hooks and for other workspaces that define one. Standalone `npm run typecheck` checks every workspace that defines a typecheck and both root projects without emitting files.
4. **`npm test`** discovers every top-level `tests/*.test.ts` file in the captured checkout. `scripts/run-tests.mjs` schedules independent files and batches on `4` to `8` workers by default, or on up to `16` when the machine has at least 11 GiB of memory, shares `NODE_COMPILE_CACHE` and limits concurrent heavy suites. On Linux, the isolated process tests and the private namespace stop suites share this pool. Sprite resume, spend fuse caller, sync service, terminal runtime and worker flush tests run one file at a time after the pool to keep other tests from delaying their deadlines. Set `INFINITE_TEST_CONCURRENCY=1` on small runners or pass `--concurrency=N` directly to the test runner. The suite covers 12-PTY live API-restart continuity, vault and SQLite encryption, eval and grader process isolation, Playwright browser smoke, and seeded crash and differential simulations.

To launch a disposable host, check it, read its state through the owner API or a paired CLI, and clean it up, follow `.agents/skills/verify-infinite/SKILL.md`.

---

## Documentation and Research Map

Open the [Documentation and Research Index](docs/README.md) for task-based reading paths, a 29-entry "Where to look in code" lookup table, and the thematic map of all 22 ADRs.

| Area | Primary docs | Graphics |
| --- | --- | --- |
| System Architecture | [docs/architecture.md](docs/architecture.md), [docs/README.md](docs/README.md), [PRODUCT.md](PRODUCT.md), [DESIGN.md](DESIGN.md) | [System Topology](docs/diagrams/system-topology.svg) |
| Session Continuity, CLI and Clients | [docs/cli.md](docs/cli.md), [docs/desktop.md](docs/desktop.md), [docs/remote-machines.md](docs/remote-machines.md), [docs/workspace-sync.md](docs/workspace-sync.md), [docs/hybrid-execution.md](docs/hybrid-execution.md), [docs/native-continuity.md](docs/native-continuity.md) | [Session Protocol and Permissions](docs/diagrams/session-protocol-and-permissions.svg), [Understanding and Clients](docs/diagrams/understanding-and-clients.svg) |
| Orchestration, Intake and MCP | [docs/teams.md](docs/teams.md), [docs/missions.md](docs/missions.md), [docs/swarm.md](docs/swarm.md), [docs/intake.md](docs/intake.md), [docs/mcp.md](docs/mcp.md) | [Orchestration Hierarchy](docs/diagrams/orchestration-hierarchy.svg) |
| Evidence, Routing, Eval and Understanding | [docs/architecture.md#evidence-store-self-improvement-and-evaluation](docs/architecture.md#evidence-store-self-improvement-and-evaluation), [docs/repository-briefings.md](docs/repository-briefings.md), [docs/repository-graphs.md](docs/repository-graphs.md), [docs/behavior-verification.md](docs/behavior-verification.md) | [Self-Improvement Loops](docs/diagrams/self-improvement-loop.svg), [Understanding and Clients](docs/diagrams/understanding-and-clients.svg) |
| Security, Isolation and Operations | [docs/security.md](docs/security.md), [docs/multi-tenant.md](docs/multi-tenant.md), [docs/hosting.md](docs/hosting.md), [deploy/ubuntu/README.md](deploy/ubuntu/README.md), [deploy/ubuntu/commissioning.md](deploy/ubuntu/commissioning.md), [deploy/proxmox/README.md](deploy/proxmox/README.md) | [Security Boundaries](docs/diagrams/security-boundaries.svg) |
| Invariants and Decision Records | [docs/adr/README.md](docs/adr/README.md) (ADR-0001 through ADR-0022), [docs/research/agent-runtimes/README.md](docs/research/agent-runtimes/README.md) | None |
