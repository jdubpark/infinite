# Feature Extraction for Infinite: T3 Code, Antigravity `/swarm`, and Fly Sprites 2

**Inspected primary sources (December 13, 2026):**
- **T3 Code (`pingdotgg/t3code`, `v0.1.16`+):** commit [`7f400a70bd29b430b6170047a4bbbb67192d9293`](https://github.com/pingdotgg/t3code/tree/7f400a70bd29b430b6170047a4bbbb67192d9293)
- **Infinite baseline:** `main` at `da098139288b6d7f69d79e00ec865f426629bf25` and interactive TUI CLI branch at `8fb0ee4b2ed4d655a3127c1d479a43685685a468`
- **Google Antigravity `/swarm` & `/teamwork`:** [`antigravity.google/docs/swarm`](https://antigravity.google/docs/swarm) and [`antigravity.google/docs/teamwork`](https://antigravity.google/docs/teamwork)
- **Fly.io Sprites 2 (`@fly/sprites`, `api.sprites.dev/v1`):** [`fly.io/sprites`](https://fly.io/sprites), [`fly.io/sprites/release-notes`](https://fly.io/sprites/release-notes/), and [`fly.io/blog/agent-swarms-on-sprites`](https://fly.io/blog/agent-swarms-on-sprites)

> [!IMPORTANT]
> **Approved architectural decisions (December 13, 2026):**
> 1. **InfiniteBox stays the persistent control, permission-fencing, and receipt authority.** Layer an application-owned `Thread` identity and `ConversationSnapshot` delta catch-up above physical `Session` workers without replacing detached workers or encrypted journals.
> 2. **Subscriptions only, with pre-authorized automatic rotation and auto-resume.** Model `ProviderInstance`, `Account`, `ContinuationDomain`, and `QuotaPool` explicitly. Never fall back to pay-per-token API keys. When an active subscription hits a corroborated usage or rate limit, InfiniteBox automatically rotates both interactive threads and `TeamRun` members to the next subscription pre-authorized on that project (`Project.authorizedAccounts`) and automatically resumes the interrupted work.
> 3. **On-demand Fly Sprites 2 habitats for both background `TeamRun` swarm workers and solo interactive `infinite tui`, web, and mobile threads.** Zero subscription logins are stored inside any Sprite (model access travels through Fly connector gateways or InfiniteBox's `codex exec-server` split), and all Sprites share the host-enforced `$300/month` and `32`-concurrent-Sprite budget and concurrency guard.
> 4. **Cute and honest hybrid Swarm rendering.** Add an Antigravity-inspired hexagonal `Hive` view, chronological `Timeline Scrubber`, live `@mention` `Board`, `Edited-File Pills`, `Screenshot Timeline Strip`, and full-screen `infinite tui` `/swarm board` (`Alt+S`), wearing `InfiniteBox`, `Sprite 2` (`forking`, `awake` + `:8080` preview, `zzz $0/hr`), and `Laptop` Habitat Capsules while visually separating `[agent claim]` inner rings from cross-family verified `[host receipt]` outer rings.

---

## 1. Executive Comparison Matrix

| Dimension | T3 Code (`7f400a70`) | Antigravity `/swarm` + Fly Sprites 2 | Infinite Baseline (`da098139` / `8fb0ee4b`) | Approved Direction for Infinite |
| --- | --- | --- | --- | --- |
| **Execution topology** | Workstation or remote server owns processes; clients attach over WebSocket RPC (`apps/server/src/ws.ts:1494-1656`). | Antigravity runs local/remote swarm workers on a shared `@mention` board; Fly Sprites 2 runs hardware-isolated 8-CPU / 4-to-32-GB / 100-GB Linux microVMs that sleep at `$0/hr` and fork from block checkpoints. | Persistent InfiniteBox detached workers (`packages/host/src/worker.ts:1523-1592`) plus optional laptop Codex executor (`packages/host/src/codex-environment.ts:790-852`). | Keep InfiniteBox as permanent control plane; run background swarm members and opt-in solo interactive `infinite tui` / web / mobile threads in forked Fly Sprites 2 VMs with zero logins stored inside the Sprite. |
| **Cross-device live attach** | Structured event-sourced projection + bounded `afterSequence` delta replay (`128` events / `1 MiB`) + `synchronized` marker (`apps/server/src/orchestration-v2/ThreadStream.ts:31-39`). | Live Swarm side-pane, status rows, and full-screen CLI `/swarm board` (`Alt+S`) with unread `New` dividers and `Alt+J` approval jump. | Lossless terminal ANSI snapshot + journal cursor (`packages/host/src/terminal-stream.ts:35-98`); Chat rebuilt by paginating raw journal/transcript files (`packages/host/src/session-content.ts:20-49`). | Add `ConversationSnapshot` + `synchronized` delta stream and off-ledger `CommandOutputHub` ring buffer alongside lossless PTY attach. Fix Expo `Conversation.tsx:10-36` pagination truncation immediately. |
| **Machine-to-machine code + task handoff** | Idle thread transfer via Git bundle with separate staged + working-tree commits, `t3code/moved/...` branches, and detached worktree fallback (`apps/server/src/peer/handoff/HandoffGit.ts:1350-2319`). | Sprites 2 live ~1s copy-on-write ext4 checkpoints on S3 Block Device + multi-Sprite checkpoint forking + durable `wss://.../exec?id=SESSION_ID` reattachment + per-service `:8080` HTTPS URLs. | Mid-turn live executor failover on patched Codex (`tests/native-ui.test.ts:390-444`), one-way `infinite sync`, and separate-folder `infinite pull` / `recover` (`packages/host/src/team-pull.ts:119-164`). | Preserve Codex mid-turn failover; add bidirectional `infinite move` / UI confirmation cards for any idle session using Git bundle + CAS chunks + detached-worktree fallback across Laptop, InfiniteBox, and Sprites 2. |
| **Mid-thread provider & model switch** | Application thread holds multiple native provider sessions; round-trip `Claude -> Codex -> Claude` resumes native sessions and injects only missing delta turns (`apps/server/src/orchestration-v2/Orchestrator.ts:3112-3172,9879-10197`). | `/swarm` pins per-worker models and switches `waiting` workers in place while keeping their conversation history. | `Session` binds to one `Provider` at launch; `POST /api/sessions/:id/resume` retains the original provider (`packages/host/src/manager.ts:892-908`). | Introduce `Thread` above `Session`, `ProviderSessionTransitionPolicy`, 16k-token budgeted `ContextHandoff` with non-evictable Objective headers and crash-safe delivery tracking, and an MCP thread-history reader. |
| **Multi-subscription & quota rotation** | Named `providerInstances`, Codex Shadow Homes sharing conversation DB across accounts (`CodexHomeLayout.ts:18-79`), vendor quota pollers, `/usage-limits`, and 1-click reset-credit redemption (`resetCreditCoordinator.ts:30-68`). Manual failover only. | Swarm pauses cleanly on quota boundary so coordinator or user can switch a waiting worker's model without retry storms. | Statistical headroom inference (`routing-headroom.ts:78-147`) and automatic team `limitFallback` (`team-launcher.ts:305-362`), keyed by `Provider` (`provider-limits.ts:13-26`, blocking same-provider account fallback). | Re-key limits, usage, and routing by `(accountId, quotaPoolId, continuationId)` and enable **pre-authorized automatic subscription rotation + automatic work resumption** across interactive threads and `TeamRun` members. |
| **Swarm visualization** | Right-panel `ThreadSubagentsPanel.tsx`, inline collapsed agent bars, and SVG `EnvironmentsMap.tsx` encoding access weight and link health dashes. | Hexagonal **Hive** view, chronological **Graph** with timeline replay scrubber, `@mention` **Board**, **Screenshot Timeline**, and full-screen CLI `/swarm board`. | Read-only `#/swarm` (`Lanes`, `Wall`, `Graph` code-touch map) with 14px geometric marks (`apps/web/src/swarm/marks.tsx:3-15`), single-machine scope, and no replay (`docs/swarm.md:220-224`). | Add **Hive** view, **Habitat Capsules** (`InfiniteBox`, `Sprite 2` fork/awake/zzz `$0/hr`, `Laptop`), **Timeline Scrubber**, **Screenshot Strip**, and `infinite tui` `/swarm board`, keeping `[host receipt]` vs `[agent claim]` visual honesty. |
| **Autonomy, safety & verification** | Defaults new threads to `full-access` (`providerPolicy.ts:32`); `/goal` is self-judged by the active model; default-on PostHog/Axiom telemetry (`AnalyticsService.ts:70-77`). | Antigravity separates `@verifier` / `Critic` / `Challenger` / `Auditor` gates; Sprites 2 enforces domain allowlists and zero-secret Connectors (`http://sprite.internal/v1/gateway/...`). | Encrypted vault, 5 non-delegable owner interrupt classes (`permission-delegation.ts:43-100`), cross-family `team-verdicts.ts` where host receipts override agent claims, spend fuses, cloud/Sprite runner checks. | Keep Infinite's strict authority, cross-family verification, enrolled cloud/Sprite check receipts, and zero-telemetry confidentiality; reject T3's `full-access` default and phone-home analytics. |

---

## 2. Pillar 1: Seamless Multi-Device & Multi-Machine Task Handoff

### 2.1 How T3 Code Eliminates Multi-Device Reconnect Friction

T3 Code decouples the user's conversation from any single OS process or terminal viewport ([`orchestrationV2.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/packages/contracts/src/orchestrationV2.ts#L2571-L2594)). `Orchestrator` serializes commands per thread without performing external I/O ([`Orchestrator.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/Orchestrator.ts#L18669-L18834)), `EventSink` commits domain events, persisted SQLite projections, command receipts, and outbox effects in one atomic transaction ([`EventSink.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/EventSink.ts#L343-L368)), and `EffectWorker` runs provider adapters asynchronously ([`EffectWorker.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/EffectWorker.ts#L957-L991)).

```mermaid
sequenceDiagram
    participant Phone as "Phone / Web / TUI Client"
    participant Host as "InfiniteBox Host (Snapshot + Delta Layer)"
    participant Worker as "Detached Worker or Fly Sprite 2"

    Phone->>Host: "Subscribe thread (afterSequence = 412)"
    alt "Delta within 128 events & 1 MiB"
        Host-->>Phone: "Replay events 413..429 + pendingRequests"
    else "Cursor stale or evicted"
        Host-->>Phone: "Authoritative ConversationSnapshot (seq = 429)"
    end
    Host-->>Phone: "synchronized marker (seq = 429)"
    Worker->>Host: "Structured turn item / CommandOutputHub ring frame"
    Host-->>Phone: "Live delta (seq = 430)"
```

Five specific mechanisms make T3 Code feel instant when moving from desktop to phone:

1. **Two-tier shell + bounded delta catch-up:** Clients subscribe first to a partial environment shell that omits dormant subagent children and older settled threads ([`shell.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/packages/client-runtime/src/state/shell.ts#L1164-L1188), [`09_connection-runtime.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/internals/09_connection-runtime.md#L50-L57)). Opening a thread sends `afterSequence`; the server replays missed events up to `128` events or `1 MiB` ([`ThreadStream.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/ThreadStream.ts#L31-L39), [`ws.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/ws.ts#L1554-L1656)) or falls back to a full projection snapshot, emits an explicit `synchronized` marker, and pins any unresolved approval or question card even if its originating turn scrolled out of the history window ([`ProjectionStore.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/ProjectionStore.ts#L10424-L10462)).
2. **Off-ledger terminal streaming (`CommandOutputHub`):** High-volume command output bypasses SQLite event persistence and streams through an in-memory ring buffer ([`CommandOutputHub.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/CommandOutputHub.ts#L30-L165), `100 ms` frame batching, `16 KiB` append cap, `MAX_LIVE_COMMANDS = 64`), preventing large build or test logs from wedging mobile hydration.
3. **Mobile wake socket-race & `alwaysOn` machine awareness:** One connection supervisor per environment ([`registry.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/packages/client-runtime/src/connection/registry.ts#L396-L416)) probes before tearing down sockets, and on mobile resume races a fresh WebSocket beside a slow probe because suspended phone OSes drop dead TCP sockets without firing `close` ([`09_connection-runtime.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/internals/09_connection-runtime.md#L13-L23)). Servers track their own uptime and set `alwaysOn: false` when online under 22 hours/day (`packages/contracts/src/environment.ts`), so opening the phone app never stalls waiting on a sleeping laptop while an `alwaysOn: true` server is reachable.
4. **Ordered multi-route auto-promotion:** Each paired host stores ranked routes (`LAN -> Tailscale -> Relay`), verifies environment identity before sending credentials ([`05_remote.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/internals/05_remote.md#L15-L20)), and promotes back to direct Tailscale or LAN automatically when returning home ([`remote-access.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/user/remote-access.md#L44-L48)).
5. **Server-owned `Queue` vs `Steer` follow-ups & offline mobile outbox:** While a turn runs, users can queue multiple follow-ups on the server, reorder them, edit them in place (`Option/Alt+Up`), or promote one into an active turn ([`QueuedRunsControl.tsx`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/web/src/components/chat/QueuedRunsControl.tsx#L96-L349), [`Orchestrator.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/Orchestrator.ts#L13356-L13748)), while mobile buffers prompts and file attachments offline and resumes upload on reconnect ([`composer.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/user/composer.md#L54-L57)).

> [!WARNING]
> **High-priority Infinite mobile bug found during source audit:** Infinite's Expo `Conversation` view (`apps/mobile/src/features/session/Conversation.tsx:10-36`) fetches a single page of 100 journal records per refresh and advances its cursor without draining `page.more`. Because `packages/host/src/session-content.ts:20-49` paginates raw journal events *before* filtering to Chat messages, any session with >100 tool/terminal journal events between messages can leave Expo Chat permanently behind the latest reply after switching tabs in `Brief.tsx:65-77,263-268` (whereas Web `apps/web/src/session-extras.tsx:24-46` and macOS `SessionModel.swift:205-232` drain `more` in a loop).

### 2.2 Bidirectional Machine Handoff (`Laptop <-> InfiniteBox <-> Sprite 2`)

Infinite already outperforms T3 Code on **unplanned mid-turn laptop disconnect** for Codex: `infinite --laptop codex` keeps the conversation on InfiniteBox and reselects the prepared cloud checkpoint inside an active turn without changing the native conversation ID or provider PID (`packages/host/src/codex-environment.ts:790-852`, `packages/host/src/hybrid-workspace.ts:440-527`, `tests/native-ui.test.ts:390-444`). However, Infinite's handoff is **Codex-only and one-way**: returning work to a laptop via `infinite recover` or `infinite pull` writes a disconnected directory (`docs/hybrid-execution.md:43-56`, `docs/workspace-sync.md:89-95`), and `packages/host/src/team-pull.ts:119-164` fails if the target branch is already checked out in the user's main worktree.

T3 Code solves intentional **bidirectional migration for every provider** ([`ThreadHandoff.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/peer/handoff/ThreadHandoff.ts#L530-L1311), [`HandoffGit.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/peer/handoff/HandoffGit.ts#L1350-L2319)):
- **Human or agent-proposed move card:** The user clicks **Continue on another machine** or tells the agent *"I'm heading out, move this to InfiniteBox."* The agent cannot self-approve the move; it emits a confirmation card ([`handlers.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/mcp/toolkits/orchestrator/handlers.ts#L236-L249)), finishes its current reply once accepted, freezes source writes (`departing`), and executes the transfer.
- **Staged + unstaged Git bundle preservation:** `HandoffGit.ts:1350-1448` packs unpushed commits, a synthetic staged-index snapshot commit, a working-tree + untracked snapshot commit, and subagent `t3code/moved/...` branches into a verified bundle, then reconstructs both the working tree and the exact `git status` staged index on the destination (`HandoffGit.ts:2226-2319`).
- **Conflict-free detached worktree landing:** If the thread's branch is already checked out on the destination machine (including with unrelated dirty edits), `HandoffGit.ts:2151-2211` leaves that checkout untouched and materializes the moved thread in a new **detached-HEAD worktree** at the thread's commit (`HandoffGit.test.ts:1633-1665`).
- **Idempotent four-stage receipt contract for Infinite:** `ThreadImportService.ts:100-112` derives a deterministic destination ID from `(sourceEnv, sourceThread, handoffId)` so network retries never duplicate threads. Because T3 marks an import succeeded even if the first continuation turn fails to start (`ThreadImportService.ts:239-282`), Infinite tracks four explicit `[host receipt]` milestones (`workspace-installed`, `conversation-imported`, `continuation-dispatched`, `continuation-observed`) and combines `HandoffGit`'s dual-index Git worktree landing with Infinite's SHA-256 CAS chunk pool (`packages/host/src/laptop-service.ts:74-104`) so transfers never hit T3's 50 MiB bundle ceiling.

---

## 3. Pillar 2: Multi-Subscription Identity, Pre-Authorized Rotation, and Auto-Resume

### 3.1 Six Orthogonal Identities on InfiniteBox

In Infinite today, a `Session` binds permanently to one `Provider` (`packages/host/src/types.ts:37-62`), `usage.ts:94-98` attributes spend via the first glob matching `providerId/modelId`, `provider-limits.ts:13-26` keys active limits by `Provider` (`claude`, `codex`, `antigravity`), and `team-types.ts:314-327` requires `limitFallback` targets to use a *different* provider. If one Claude or Codex subscription hits its 5-hour cap while a second subscription on the same provider still has 80% remaining, Infinite conflates both accounts.

Building on T3 Code's four-entity adapter split ([`ProviderAdapter.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/packages/provider-core/src/server/ProviderAdapter.ts#L809-L1033), [`03_providers.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/internals/03_providers.md#L9-L13)), Infinite introduces **six explicit identities**:

```mermaid
flowchart LR
    Thread["Logical Thread (threadId)"] --> Run1["Turn 1..3: Session S1"]
    Thread --> Run2["Turn 4: Session S2 (Auto-Rotated)"]
    Thread --> Run3["Turn 5: Session S3 (Cross-Provider)"]

    Run1 --> InstA["ProviderInstance: codex-sub-a"]
    Run2 --> InstB["ProviderInstance: codex-sub-b"]
    Run3 --> InstC["ProviderInstance: claude-sub-a"]

    InstA --> Acc1["Account: Subscription A"] --> Pool1["QuotaPool: codex-pool-a (0% left)"]
    InstB --> Acc2["Account: Subscription B"] --> Pool2["QuotaPool: codex-pool-b (85% left)"]
    InstC --> Acc3["Account: Subscription C"] --> Pool3["QuotaPool: claude-pool-a (72% left)"]

    InstA --> ContX["Continuation Domain: shared-codex-shadow-home"]
    InstB --> ContX
```

1. **`threadId` (Durable user conversation):** Owned by InfiniteBox across web, mobile, macOS, CLI, and `infinite tui`. Survives model switches, subscription rotations, and machine or Sprite moves.
2. **`sessionId` (Physical worker/recording):** Preserves Infinite's immutable audit journal and native PID lifecycle.
3. **`providerInstanceId` (Configured driver runtime):** Maps to structured adapters (`CodexAdapterV2.ts` app-server JSON-RPC, `ClaudeAdapterV2.ts` Agent SDK stream, `AntigravityAdapterV2.ts` ACP, `OpenCode2Client.ts` HTTP+SSE, generic `AcpSessionRuntime.ts`) alongside Infinite's existing PTY workers, stripping ambient environment credentials (`03_providers.md:11-13`).
4. **`accountId` + host-resolved subscription bindings (no pay-per-token API keys):** Isolates `CLAUDE_CONFIG_DIR` ([`ClaudeHome.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/provider/Drivers/ClaudeHome.ts#L154-L167)), `ANTIGRAVITY_DATA_DIR` ([`AntigravityDriver.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/provider/Drivers/AntigravityDriver.ts#L432-L496)), saved ChatGPT OAuth/device-code profiles ([`CodexChatGptAuth.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/provider/CodexChatGptAuth.ts#L174-L191), [`CodexCliAuth.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/provider/CodexCliAuth.ts#L104-L188)), and Fly connector `claude setup-token` gateways. Versioned credential bindings on InfiniteBox avoid T3 Code's disruption where re-authenticating stops active sibling sessions (`ProviderAuthService.ts:98-154`).
5. **`continuationId` (Codex Shadow Homes):** T3 Code's [`CodexHomeLayout.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/provider/Drivers/CodexHomeLayout.ts#L18-L79) (`CodexDriver.ts:358-368`) stores separate `auth.json` bindings in shadow homes while sharing the underlying Codex conversation storage. Two Codex subscriptions sharing a `continuationId` within the same owner trust scope switch mid-task via **native `thread/resume`** (`restart_and_resume`) with zero context loss.
6. **`quotaPoolId` (Authoritative + inferred subscription headroom):** Deduplicates one subscription across laptop + InfiniteBox ([`usageLimits.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/packages/shared/src/usageLimits.ts#L223-L429)) and pairs vendor subscription probes (`CodexAdapterV2.ts:5889-5927`, `claudeUsageLimits.ts:201-230`, `antigravityUsageLimits.ts:146-190`, `OpenCode` Go `driver.ts:566-594`, and custom HTTP JSON quota endpoints in [`usage.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/user/usage.md#L50-L76)) with Infinite's statistical 5h/7d headroom estimator (`packages/host/src/routing-headroom.ts:78-147`).

### 3.2 Round-Trip Cross-Provider Handoff & Pre-Authorized Automatic Rotation

When a user switches mid-thread (`Claude -> Codex -> Claude`) or an active subscription hits a corroborated quota wall:

1. **Pre-authorized automatic rotation and work resumption (Owner Policy, 2026-12-13):** Unlike T3 Code (`usageLimitRecovery.ts:13-66`, `OrchestratorMcpService.ts:1912-1960`) and Antigravity `/swarm`, which pause on a quota error or require manual reassignment, InfiniteBox checks `Project.authorizedAccounts` for the active repository:
   - First, it prefers another pre-authorized subscription on the **same provider** with an available `QuotaPool` (using instant native `thread/resume` when `continuationId` matches, such as Codex Shadow Homes).
   - Second, if all authorized subscriptions on that provider are exhausted, it selects an approved cross-provider subscription profile (`limitFallback` / `routing-policy.ts`) that satisfies tier and cross-family reviewer constraints (`team-verdicts.ts`).
   - Third, InfiniteBox **automatically resumes the interrupted turn or `TeamRun` assignment** and writes a `[host receipt]` timeline boundary naming the rotated account and handoff mode. It never falls back to a pay-per-token API key or an account outside `Project.authorizedAccounts`.
2. **Round-trip portable context handoff (`ContextHandoff`):** Adapted from T3 Code's [`ProviderSwitchService.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/ProviderSwitchService.ts#L83-L120), [`handoffBudget.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/packages/provider-core/src/server/handoffBudget.ts#L15-L315), and [`ContextHandoffDelivery.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/orchestration-v2/ContextHandoffDelivery.ts#L28-L164):
   - Pins a **non-evictable Objective & Accepted Constraints header** (fixing T3's `handoffBudget.ts:283-305` gap where oversized early messages can be skipped), followed by a 16,000-token (64,000-byte ceiling) selection of the latest turn, command outcomes (exit code + last 2,000 chars), changed file paths + checkpoint ref, plans, and interruption notes; never truncates the user's new prompt.
   - Delivers native `thread/inject_items` to Codex (`CodexAdapterV2.ts:9663-9687`) or attributed transcript context to Claude/Antigravity/OpenCode, journals `pending | injected | inline` before dispatch so host crashes never duplicate history, exposes an MCP thread-history reader for omitted turns, and injects **only intervening delta turns** when switching back to an earlier provider's native session (`Orchestrator.ts:3112-3172,10112-10197`).

---

## 4. Pillar 3: Cute and Effective Swarm Rendering (Antigravity `/swarm` + Fly Sprites 2)

### 4.1 Why Infinite's Current Swarm View Is Honest Yet Austere

Infinite's web `#/swarm` (`apps/web/src/swarm/SwarmView.tsx`, `Lanes.tsx`, `Wall.tsx`, `Graph.tsx`, `marks.tsx`, `docs/swarm.md`) already has strong epistemic honesty:
- It distinguishes `[agent claim]` (`reported` hollow disc, `"merge reported (agent report)"`) from `[host receipt]` checks (`Lanes.tsx:8-14,62-68`).
- Its `Graph.tsx:105-115` separates `planned` (dashed), observed tool `read` (dotted) / `edit` (thin solid), and Git `integrated` (heavy solid) code-area edges.
- It computes 9 prioritized wait reasons (`packages/host/src/team-wait-reasons.ts`: `owner-decision`, `provider-prompt`, `stalled`, `spinner-only`, `provider-limit`, `worker-slot`, `dependency`, `integration-order`, `linear-sync`).

However, every agent renders as an identical 14px monochrome circle, square, or diamond (`apps/web/src/swarm/marks.tsx:3-15`), `docs/swarm.md:220-224` restricts the view to **one active machine with no timeline replay, no controls, and no board feed**, `infinite tui` has no visual swarm board, and cloud sandboxes have no habitat identity.

### 4.2 Fly Sprites 2 Habitats for Both Swarms and Solo Interactive Threads

Combining **Antigravity's `/swarm` UI** ([`antigravity.google/docs/swarm`](https://antigravity.google/docs/swarm)), **T3 Code's [`EnvironmentsMap.tsx`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/web/src/components/settings/EnvironmentsMap.tsx#L143-L180) & [`ThreadSubagentsPanel.tsx`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/web/src/components/chat/ThreadSubagentsPanel.tsx#L1-L180)**, and **Fly.io Sprites 2** ([`fly.io/sprites`](https://fly.io/sprites), [`agent-swarms-on-sprites`](https://fly.io/blog/agent-swarms-on-sprites)) unifies background swarm execution and solo interactive sandboxes:

```mermaid
flowchart TD
    subgraph Hive["Infinite Swarm Hive & Hybrid Habitat Canvas"]
        Coord["Coordinator Bee (InfiniteBox · Neon · Active)"]
        W1["@api-worker (Sprite 2 #s-01 · Astra · Awake · Preview :8080)"]
        W2["@ui-worker (Sprite 2 #s-02 · Opus · Awake · Screenshot #4)"]
        W3["@db-worker (Sprite 2 #s-03 · Sol · Warm/Sleeping $0/hr zzz)"]
        Solo["Solo Thread (Sprite 2 #s-04 · TUI/Web Interactive · Awake)"]
        Ver["@verifier (Sprite 2 Check Fork · Cross-Family Astra · Receipt Green)"]
    end

    Base["Golden Repo Checkpoint (100 GB ext4 on S3 Block Device)"] -. "1s CoW Fork" .-> W1
    Base -. "1s CoW Fork" .-> W2
    Base -. "1s CoW Fork" .-> W3
    Base -. "1s CoW Fork" .-> Solo
    Base -. "Clean Check Fork" .-> Ver

    Coord -- "@mention brief" --> W1
    Coord -- "@mention brief" --> W2
    Coord -- "@mention brief" --> W3
    W1 -- "Git bundle + claim" --> Ver
    W2 -- "Preview URL + claim" --> Ver
    Ver -- "Host receipt PASS" --> Coord
```

1. **Shared Golden Checkpoints for Background Members and Solo Interactive Threads (Owner Decision, 2026-12-13):**
   - InfiniteBox maintains a golden Sprite 2 checkpoint per `(repository, lockfile hash, toolchain receipt)` on Sprites 2's copy-on-write `ext4` S3 Block Device (`8 CPUs`, `4-32 GB` usage-billed RAM, `100 GB` thin volume; up to 30 forks/min and 10,000 live forks per checkpoint).
   - Both background `TeamRun` / `Goal` / `Mission` members **and** on-demand solo interactive threads (`infinite tui --sprite`, `/sprite`, `infinite --sprite`, or web/mobile **"Run in Sprite sandbox"**) fork from that golden checkpoint in seconds.
   - Interactive clients attach through InfiniteBox to Sprites 2's persistent WebSocket TTY exec session (`wss://api.sprites.dev/v1/sprites/NAME/exec?...&tty=true`, reattaching seamlessly via `?id=SESSION_ID`) alongside `ConversationSnapshot`.
2. **Zero Logins in Sprites & Host-Enforced Budget Caps:**
   - No subscription login or API key ever touches a Sprite's disk or environment: Claude Code routes through Fly's internal connector gateway (`http://sprite.internal/v1/gateway/...` holding a `claude setup-token`), and Codex either keeps the conversation + ChatGPT login on InfiniteBox while driving `codex exec-server` inside the Sprite or uses a host-refreshed connector gateway token, paired with scoped `fm2_` child tokens (`name_prefix`, `max_sprites`, `ttl`) and domain-allowlist network policies.
   - InfiniteBox enforces the owner's hard ceiling of **`$300/month` and `32` concurrent Sprites** across background and solo Sprites alike, holding new launches and sending a push alert at either cap without killing running work.
3. **Scale-to-Zero `$0/hr` Sleep & Per-Service `:8080` Previews:**
   - Releasing keep-awake leases when a turn settles lets idle solo and waiting swarm Sprites drop `running -> warm -> cold` (`$0/hr` compute; `~$0.02/GB-month` cold disk), waking with every installed package and uncommitted file intact on the next message or HTTP request to their private org-scoped `:8080` preview URL.

### 4.3 Five Visual & Interactive Upgrades for Infinite Swarm (`Web`, `Mobile`, `macOS`, and `infinite tui`)

1. **Hexagonal `Hive` View, Role/Family Mascots, Habitat Capsules & Honesty Rings:**
   - Add **`Hive`** alongside `Lanes`, `Wall`, and `Graph` in `apps/web/src/swarm/SwarmView.tsx:37`, placing the Coordinator in a central primary hexagon surrounded by task-clustered worker hexagons and solo sandboxes.
   - Pair accessible vector/pixel agent mascots (Coordinator bee, Scout firefly, Implementer builder-bot with Gemini/Codex/Claude family crest, Verifier shield-owl, Monitor sleepy lantern) with **Habitat Capsules** (`InfiniteBox`, `Sprite 2` showing `forking` / `awake :8080` / `zzz · $0/hr`, and `Laptop`) and strict **`PRODUCT.md` Honesty Rings** (dashed inner ring for `[agent claim]` report vs. solid emerald outer perimeter ring only after cross-family `@verifier` + enrolled runner `[host receipt]` pass).
2. **Chronological Timeline Scrubber & Accessible Edge Encoding:**
   - Record compact swarm milestone frames (`brief-posted`, `sprite-forked`, `mention`, `prompt-opened`, `account-rotated`, `sprite-slept`, `check-receipt`, `verdict`) so users scrub frame-by-frame through `@mention` interactions and click **Live** to snap back, using stroke width for authority level and dash patterns for link/habitat health (`EnvironmentsMap.tsx:143-180`).
3. **Overview Header with Edited-File Pills & Live Screenshot Timeline Strip:**
   - Anchor selected Teams and Missions with the pinned `TeamRun.objective`, clickable Edited-File Pills opening turn-scoped diffs, and a Screenshot Timeline Carousel fed automatically by Sprite 2 `:8080` previews and cloud browser checks.
4. **Live `@mention` Board Feed & Lease-Fenced `@worker` Steering Drawer:**
   - Pair `TeamEvidenceBoard` (`Host receipt` / `Agent claim` / `Owner direction`) with an Antigravity-style chronological Board feed featuring per-member unread **`New`** dividers, `Follow` toggle, and direct `@worker` steering that acquires the worker's control lease safely.
5. **Zero-Drain Event Micro-Animations & Full-Screen `infinite tui` `/swarm board` (`Alt+S`):**
   - Run short, `prefers-reduced-motion`-safe transitions only on state changes (0% idle GPU spin), and bring Antigravity CLI's 3-pane **`/swarm board` (`Alt+S`)** (`Roster` with model + Sprite habitat `awake`/`zzz $0` | `Board Posts` | `Message & Diff`) and **`Alt+J` next-approval jump** directly into `infinite tui` (`packages/host/src/tui-cli.ts`).

---

## 5. Ranked Catalog of 10 Additional Beloved T3 Code Features to Extract

| Rank | Feature & T3 Code Source | Why Users Love It | Infinite Adaptation (Respecting `PRODUCT.md`) |
| --- | --- | --- | --- |
| **1** | **Per-turn hidden-ref Git checkpoints & "Edit from here" rewind** ([`CheckpointStore.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/checkpointing/CheckpointStore.ts#L71-L117), [`CheckpointDiffQuery.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/checkpointing/CheckpointDiffQuery.ts#L102-L150), [`CheckpointRollbackService.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/server/src/checkpointing/CheckpointRollbackService.ts#L171-L655)) | Snapshots under `refs/t3/checkpoints/...` add zero fake commits, filter out `git pull`/`rebase` noise (`!isGitImport`), and let users rewind chat alone or chat + files safely. | Snapshot hidden refs (`refs/infinite/checkpoints/...`) on InfiniteBox/Sprites 2 per turn; enforce `CheckpointRestoreSafety.ts:21-232` checkout isolation, refuse if provider lacks conversation rewind, and mark prior `[host receipt]` checks stale on revert. |
| **2** | **Diff line-quote, Assistant `Cite` chips & bounded PR Watch** ([`AnnotatableCodeView.tsx`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/web/src/components/chat/AnnotatableCodeView.tsx#L128-L387), [`AssistantSelectionToolbar.tsx`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/web/src/components/chat/AssistantSelectionToolbar.tsx#L30-L249), `pullRequestWatch.ts:54-250`) | Selecting lines in a diff/file or assistant plan attaches relocating context chips straight into the composer; PR Watch wakes the agent on CI failures or reviews (capped at 10 wakes). | Add quote/`Cite` chips to web, mobile, and macOS composers; implement PR Watch as a bounded `Signal` source feeding `RoutineService` / `GoalService` under explicit `pre-push` hook approval (`permission-modes.md:16-22`). |
| **3** | **Zero-token `gateScript` preflights on scheduled tasks** (`ScheduledTaskService.ts:108,1158-1268`, [`scheduledTask.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/packages/contracts/src/scheduledTask.ts#L277)) | A 60s shell preflight checks deterministic conditions and skips agent launch on non-zero exit, spending 0 LLM tokens. | Add optional `gateScript` to Infinite `RoutineService` (`packages/host/src/routines.ts:81-250`), **hashed into the sealed `authority` digest** at owner approval time so agents can never tamper with it, and run it on an enrolled cloud/Sprite runner. |
| **4** | **Ephemeral `/side` (`/btw`) side chats** ([`SideThreadPane.tsx`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/apps/web/src/components/chat/SideThreadPane.tsx#L210-L219), `CommandPolicy.ts:438-461`, [`thread-sidebar.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/user/thread-sidebar.md#L133-L141)) | Ask a quick question about a passage or tool call in a side tab while the main turn keeps working, without polluting prompt history; 1-click **Add to chat**. | Support `/side` across web, mobile, and `infinite tui` bound to `team-workspace.ts` `assertMemberReadOnly` so side chats never mutate files, `TeamRun.objective`, or active run state. |
| **5** | **Non-destructive inbox triage: `Snooze` (with early wake), soft `Settle`, 5s Undo & drag-to-settle** (`ThreadSettlementService.ts:185-446`, `Sidebar.snooze.ts:21-65`, `Sidebar.pointer.ts:17-153`) | Keeps 20+ concurrent threads tidy: snoozed threads keep working and wake immediately on approvals/questions/errors; merged-PR threads auto-settle and clean up dev servers. | Add server-owned `snoozedUntil` (with unconditional wake on `needs-input`, `halt`, or spend fuse) and `settledAt` to Infinite sessions/teams, strictly as UI triage state separate from completion verdicts. |
| **6** | **Rich interactive question cards, option previews & per-question file uploads** (`ComposerPendingUserInputPanel.tsx:42-389`, `orchestrationV2.ts:1700-1719`, `HtmlRenderFrame.tsx:38-156`) | Multi-step clarification renders with `1..9` hotkeys, 200ms auto-advance, per-choice Markdown preview panes, file attachments per question, and sandboxed inline visual diagrams. | Upgrade Infinite's `DecisionQueueView` (`apps/web/src/decision-queue.tsx:58-290` and mobile `/decisions`) with per-option `preview` panes and project-scoped file attachments. |
| **7** | **Declarative repo worktree lifecycle (`t3.json`) & pending teardown GC** ([`t3ProjectFile.ts`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/packages/contracts/src/t3ProjectFile.ts#L26-L179), `ProjectSetupScriptRunner.ts:56-250`, `PendingSettleScripts.ts:18-91`) | Worktrees auto-install dependencies, launch preview servers, stream setup stages, and run `cargo clean` / teardown scripts on settle while sparing dirty worktrees from GC. | Support declarative `setup` / `preview` / `settleClean` hooks executed **only on InfiniteBox or forked Sprites 2** after explicit owner digest approval for that repository. |
| **8** | **Dual-mode in-app Browser Preview + DOM Element-to-Chip picker** (`PreviewView.tsx:1-160`, `apps/server/src/mcp/toolkits/preview/tools.ts:45-160`, [`05_remote.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/internals/05_remote.md#L55-L70)) | Streams remote headless Chromium (or tunnels loopback via authenticated user-verified proxy) with an element picker that drops DOM selectors + screenshots into the composer. | Host preview tabs on InfiniteBox or via Sprites 2 per-service HTTPS URLs (`:8080`), feeding both interactive element-annotation chips and the Swarm Screenshot Timeline. Disable local cookie import by default. |
| **9** | **Rich composer polish: 32 KiB+ paste auto-fold, `Cmd+S` prompt stash, Tab next-prompt & local Kokoro/Whisper voice** ([`composer.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/user/composer.md#L7-L195), `useComposerStash.ts`, `voice-input.md`) | Huge log pastes fold into clean attachments instead of lagging the editor; `Cmd+S` stashes up to 100 drafts with attachments; word-timed `Read aloud` works offline. | Bring `infinite tui`'s `@`/`/` palette + T3's 32 KiB paste auto-fold and `Cmd+S` host-synced prompt stash to Infinite Web, Mobile, and `InfiniteDesktop`. |
| **10** | **macOS Window `SnapShots` (`AXUIElement` + screenshot) & encrypted Mobile Live Activities** (`DesktopSnapShot.ts:100-290`, `AgentActivity.tsx:25-120`, `linkedPrompt.ts:17-79`) | Double-Shift captures any OS window's pixels + accessibility control tree into the draft; iOS Live Activities show turn progress on the Lock Screen; prompt links strip hidden Unicode. | Add opt-in double-Shift `AXUIElement` capture with pre-send text disclosure to native Swift `InfiniteDesktop` (`apps/macos`), Unicode-scrubbed prompt deep links, and opaque-ID encrypted Live Activities on iOS/Android. |

---

## 6. Four T3 Code Anti-Features Infinite Rejects

> [!CAUTION]
> Copying convenience shortcuts blindly from T3 Code would break Infinite's security and honesty guarantees (`PRODUCT.md` and `AGENTS.md`). Infinite explicitly rejects these four patterns:

1. **Default-on telemetry, provider-credential hashing, and cleartext relay metadata:** T3 Code previously hashed local Codex/Claude auth files for analytics ([`08_product-analytics.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/internals/08_product-analytics.md#L9-L14), removed in PR `#42299`), still ships default-on PostHog (`AnalyticsService.ts:70-77`) without a web/desktop UI toggle ([`telemetry.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/user/telemetry.md#L9-L14)), and sends cleartext project/thread titles to T3 Connect for push notifications (`telemetry.md:32`). Infinite preserves zero phone-home telemetry, sealed `vault.ts` storage, blind ciphertext relays (`packages/host/src/relay.ts`), and opaque notification payloads.
2. **`"full-access"` permission defaults, API-key fallbacks, and self-judged `/goal` loops:** T3 Code defaults new threads to `"full-access"` (`providerPolicy.ts:32`, `Orchestrator.ts:6662-6673`) and lets the active provider decide when `/goal <criteria>` is satisfied (`Orchestrator.ts:8396-8696`). Infinite keeps its 5 non-delegable owner interrupt classes (`permission-delegation.ts:43-100`), subscriptions-only policy, enrolled cloud/Sprite check receipts (`cloud-executor.ts`), and mandatory cross-family read-only evaluators (`team-verdicts.ts:36-99`, `reviewer-isolation.ts:12-71`).
3. **Wholesale replacement of detached workers with bounded-window SQLite event sourcing:** T3 Code's `EventSink` prunes old events ([`01_architecture.md`](https://github.com/pingdotgg/t3code/blob/7f400a70bd29b430b6170047a4bbbb67192d9293/docs/internals/01_architecture.md#L45-L47)) and treats command commit as acknowledgment before side effects run. Infinite's detached workers, Sprites 2 durable WebSocket `exec` sessions, encrypted journals, and explicit uncertain-delivery receipts (`session-control-client.ts:73-109`) remain the execution bedrock, with `ConversationSnapshot` projections layered on top.
4. **Implicit cross-account or cross-project ambient sharing:** Automatic subscription rotation operates strictly inside `Project.authorizedAccounts` so a personal subscription never implicitly runs on a work repository, and local browser cookie import stays disabled across project scopes (`PRODUCT.md:69`).

---

## 7. Phased Implementation Roadmap

1. **Wave P0 (Continuity & Multi-Subscription Foundations):**
   - Fix Expo `Conversation.tsx:10-36` `page.more` pagination truncation and ship `GET /api/sessions/:id/conversation-snapshot` + `synchronized` delta cursor + off-ledger `CommandOutputHub` terminal ring buffer.
   - Introduce `ProviderInstance`, `Account`, `ContinuationDomain` (including Codex Shadow Homes), and `QuotaPool` identities; re-key `usage.ts`, `provider-limits.ts`, and `routing-headroom.ts` from `Provider` to `(accountId, quotaPoolId)`; and expose subscription quota probes in web, mobile, macOS, and `infinite tui` (`/accounts`, `/usage`).
2. **Wave P1 (Pre-Authorized Auto-Rotation, Bidirectional Handoff & Solo Sprite 2 Sandboxes):**
   - Ship logical `Thread` continuity, round-trip cross-provider `ContextHandoff` (with non-evictable Objective header, crash-safe delivery ledger, delta-only return resumption, and MCP thread-history reader), and **pre-authorized automatic subscription rotation with automatic work resumption**.
   - Ship server-owned `Queue` vs `Steer` follow-ups (with offline mobile outbox), multi-route `alwaysOn` connection supervision in `@infinite/remote`, and bidirectional `infinite move` dual-index Git-bundle + CAS detached-worktree migration across Laptop, InfiniteBox, and Fly Sprites 2.
   - Extend Fly Sprites 2 golden-checkpoint sandboxes, zero-login connector gateways, `:8080` preview URLs, and `$0/hr` idle sleep (`$300/month` and `32`-Sprite host cap) to **on-demand solo interactive `infinite tui`, web, and mobile threads**.
3. **Wave P2 (Cute Hybrid Swarm UI & Daily Workflow Craft):**
   - Ship Antigravity-inspired Swarm `Hive` view, role/family mascots, `InfiniteBox` / `Sprite 2` / `Laptop` Habitat Capsules, `[agent claim]` vs `[host receipt]` Honesty Rings, `Timeline Scrubber`, `Screenshot Strip`, live `@mention` `Board`, and full-screen `infinite tui` `/swarm board` (`Alt+S` + `Alt+J`).
   - Ship per-turn hidden-ref checkpoints (`refs/infinite/checkpoints/...`) with coordinated **Edit from here** rewind, diff/plan Quote and `Cite` composer chips, bounded PR Watch signals, `assertMemberReadOnly` `/side` chats, and `Routine.authority`-sealed zero-token `gateScript` preflights.
