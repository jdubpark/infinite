# Native CLI TUI design for Infinite

Date: 2026-12-16. Status: accepted design.

## 1. Decision and scope

Infinite replaces its four separate full-screen terminal scripts with one native terminal workbench package (`packages/tui`, `@infinite/tui`), built in pure TypeScript on Node 22 and bundled into the single-file CLI (`packages/host/src/client-entry.ts`).

Running `infinite` in an interactive terminal opens the workbench directly, scoped to the current directory's bound project when one exists. Existing subcommands (`infinite board`, `infinite team watch`, `infinite mission watch`) open the same workbench at their target view with zero screen bounce between views. Non-interactive commands, piped output, `--help`, and `--json` stay fast, stdout-clean, and unchanged.

### Why existing CLI views fall short

Current interactive CLI surfaces are four separate raw-ANSI scripts:

- Bare `infinite` prints a 90-line help wall and exits ([client-entry.ts](../../../packages/host/src/client-entry.ts#L4-L95)).
- `infinite board` redraws the whole screen with `\x1b[H\x1b[J` every two seconds, uses a single-line composer that only slices from the end, and exits the alternate screen to launch `team watch` or `mission watch` ([board-cli.ts](../../../packages/host/src/board-cli.ts#L536-L697)).
- `infinite team watch` and `infinite mission watch` render single-column wrapped text dumps, strip ANSI color from agent screens (`visibleScreen`), and print copy-paste CLI commands for answering decisions instead of answering inline ([team-watch.ts](../../../packages/host/src/team-watch.ts#L186-L256), [team-watch-board.ts](../../../packages/host/src/team-watch-board.ts#L240-L293), [mission-watch.ts](../../../packages/host/src/mission-watch.ts#L324-L473)).
- Streamed sessions rely on a modal readline editor (`Ctrl+E`) that clears the terminal and lacks cursor-rich multi-line drafting ([client-draft.ts](../../../packages/host/src/client-draft.ts#L44-L61)).
- The CLI has no Decision Queue surface (`GET /api/decision-queue`), no Swarm surface, and no structured Session Chat view (`GET /api/sessions/:id/messages`), even though the host already serves every one of those endpoints.

### Terminal mechanics adopted for Infinite

The design adopts concrete terminal mechanics proven in modern agent CLIs (OpenCode, Antigravity, Codex, and Claude Code) and binds them to Infinite's persistent cloud-host model:

| Capability | Reference pattern | Infinite application |
| --- | --- | --- |
| Zero-flicker frame updates | Cell diffing with DEC 2026 synchronized output | Double-buffered 2D cell grid in `@infinite/tui` wrapped in `\x1b[?2026h` and `\x1b[?2026l`, capped at 60 fps and idle at 0% CPU |
| Immediate entry and docked composer | Prompt-first workbench shell | Bare `infinite` enters the workbench with a local multi-line composer anchored at the bottom; typing never waits on the network |
| Reliable keyboard and paste protocol | Kitty Keyboard Protocol and collapsed paste pills | Push Kitty CSI u (`\x1b[>1u`) with `modifyOtherKeys` fallback so `Shift+Enter` adds a newline and `Enter` submits; bracketed pastes over 6 lines collapse into `[Pasted #1 · N lines]` tokens |
| Command palette, slash menu, `@` pickers | `Ctrl+P`/`Ctrl+K` palette and `/` / `@` popups | Floating autocomplete anchored above the composer for `/commands`, `@project`/`@session`/`@team`/`@file` fuzzy references, and `Ctrl+K` global actions |
| Split-pane orchestration and live activity | Swarm and checklist visibility with side inspector | Responsive 1, 2, or 3 pane layout for Board, Decision Queue, Swarm, Team Blackboard + Inspector, Mission DAG + Child Entries, and Session Chat + Live Terminal |
| Safe exit and provider handoff | Terminal restoration invariants | One `TerminalSessionGuard` restores all terminal modes on exit, crash, and before handing the TTY cleanly to a live provider PTY or `--local-ui` |

---

## 2. Runtime architecture and technology choice

### Selected runtime: `@infinite/tui` in pure TypeScript (Node 22 ESM)

Create a workspace package at `packages/tui` with zero native dependencies. Lazy-import it from `packages/host/src/client.ts` only when an interactive TTY command starts, so non-interactive scripts incur zero load cost.

```mermaid
flowchart TB
  CLI["infinite CLI (client-entry.ts)"] --> Guard["TerminalSessionGuard (raw, alt-screen, Kitty, mouse, focus)"]
  CLI --> Store["Workbench Store (reducers + IdempotentActionStore)"]
  Store --> Sync["LiveSyncEngine (SSE /api/events + bounded pollers)"]
  Store --> Drafts["localDraftStore (encrypted mode-0600 drafts)"]
  Sync --> Host["Infinite Host API + WebSocket terminal stream"]
  Store --> Layout["Flex/Split Layout Engine (breakpoints 90 / 150 cols)"]
  Layout --> Buffer["Double-Buffered CellGrid (front / back + Intl.Segmenter)"]
  Buffer --> Emitter["Differential ANSI Emitter (DEC 2026 sync frames)"]
  Emitter --> TTY["User Terminal"]
  TTY --> Input["Input Decoder (Kitty CSI u, modifyOtherKeys, SGR mouse, DEC 2004, DEC 1004)"]
  Input --> Store
  Store -. "suspend / resume TTY" .-> Native["Provider PTY attach() or --local-ui"]
```

### Tradeoffs against alternative stacks

| Option | Strengths | Why rejected as default |
| --- | --- | --- |
| **Pure TS cell-buffer (`@infinite/tui`)** (selected) | Reuses 100% of Infinite's TypeScript contracts (`client-api.ts`, `client-transport.ts`, `client-draft-store.ts`, `decision-queue-model.ts`, `@xterm/headless`). Preserves single-file esbuild distribution in [install-client.mjs](../../../scripts/install-client.mjs). Testable with deterministic headless `VirtualTerminal` and seeded simulators on InfiniteBox. | Cold startup sits around 35 to 60 ms on Node 22 instead of 5 ms for a native binary. |
| **Rust (Ratatui)** | Fastest startup (~5 ms), minimal RSS, mature widget library. | Duplicates 25+ TypeScript client modules, Zod schemas, draft encryption, sync, and `--laptop` handoff, or forces a two-process IPC bridge that complicates crash cleanup and packaging. |
| **Ink (React)** | Familiar component syntax. | Stock Ink renders linear streams rather than a 2D cell grid, flickers under split-pane updates, lacks Kitty keyboard and SGR mouse primitives, and adds React plus Yoga WASM to the CLI bundle. |
| **OpenTUI (Zig + Bun)** | Native cell-buffer performance with TS API. | Requires Bun and platform-specific Zig binaries, which breaks the Node 22 `make` and `install-client.mjs` pipeline. |

The Workbench Store and View-Model layer stay strictly decoupled from the CellGrid Emitter. If a sub-10 ms compiled binary is needed later, a thin Ratatui frontend can mount the same state contract without changing any view logic or safety invariant.

### Core low-level primitives in `packages/tui`

1. **Cell Grid and Differential Emitter (`packages/tui/src/render/`)**:
   - Each cell stores `{ grapheme: string, width: 0 | 1 | 2, fg: Color, bg: Color, attrs: number, linkId: number }`.
   - Grapheme segmentation uses Node 22's built-in `Intl.Segmenter(undefined, { granularity: "grapheme" })` paired with a compact East Asian Wide and Emoji width table. Wide characters write a width-2 lead cell and a width-0 continuation cell so borders never misalign on Korean, Japanese, Chinese, or emoji text.
   - Each paint diffs `back` against `front`, emits minimal CUP cursor moves and SGR deltas, wraps the full diff in `\x1b[?2026h` and `\x1b[?2026l` (DEC Synchronized Output), and flushes in one `stdout.write` call.
   - Frame scheduling coalesces state updates to a 16 ms cadence (60 fps ceiling). When nothing changes, zero timers fire for rendering.
2. **Input Protocol Decoder (`packages/tui/src/input/`)**:
   - Enables Kitty Keyboard Protocol (`\x1b[>1u`) and xterm `modifyOtherKeys` (`\x1b[>4;2m`) on enter, with automatic fallback on older terminals.
   - Enables Bracketed Paste (`\x1b[?2004h`). Pastes never trigger submit; pastes longer than 6 lines or 600 characters collapse into inline editable pills (`[Pasted #1 · 42 lines]`) that expand on `Ctrl+E` and transmit verbatim on submit.
   - Enables SGR Mouse (`\x1b[?1000h\x1b[?1002h\x1b[?1006h`) for click focus, tab switching, row selection, and wheel scrolling inside the hovered pane. Holding `Shift` passes selection to the host terminal emulator. Users can disable mouse capture with `/mouse off` or `--no-mouse`.
   - Enables Focus Reporting (`\x1b[?1004h`, `CSI I` / `CSI O`) so the freshness state machine knows whether the user's terminal window is visible.
   - Buffers incomplete escape sequences across `stdin` chunks with a 25 ms disambiguation timer for bare `Esc` versus `Alt+key`.
3. **Terminal Session Guard (`packages/tui/src/terminal/guard.ts`)**:
   - Tracks every enabled terminal mode flag in one object.
   - Registers idempotent cleanup on normal exit, `SIGINT`, `SIGTERM`, `SIGHUP`, and `uncaughtException`.
   - Exposes `suspendForChild(fn)` to atomically disable mouse, focus, paste, Kitty mode, alt-screen, and raw mode before handing the TTY to `attach()`, `--local-ui`, `$EDITOR`, or `$PAGER`, then re-enables all active modes and forces a full `front`-buffer invalidation on return.
4. **Adaptive Theme and Color Probing (`packages/tui/src/theme/`)**:
   - Probes terminal background color once at startup with OSC 11 (`\x1b]11;?\x07`, 60 ms timeout, skipped over dumb/non-TTY streams).
   - Maps Infinite's [DESIGN.md](../../../DESIGN.md#L4-L35) tokens directly into two adaptive palettes plus fallback modes:

| Semantic role | Warm Paper Light (light terminal) | Forest Instrument Dark (dark terminal) | ANSI 16 fallback | `NO_COLOR` |
| --- | --- | --- | --- | --- |
| Primary canvas | `#fafaf6` (`paper`) | `#1b2320` (`instrument-canvas`) | default bg | plain |
| Rail / inset surface | `#eeeee7` (`canvas`) | `#202923` (`terminal-surface`) | default bg | plain |
| Selected row | `#dce3d5` (`selected-row`) | `#2a3b33` | reverse / dim bg | `>` marker + inverse |
| Primary ink | `#222a27` (`ink`) | `#e6ebe3` (`instrument-ink`) | default fg | plain |
| Muted metadata | `#59645e` (`muted-ink`) | `#86938c` (`instrument-muted-ink`) | bright black / dim | dim |
| Border / rule | `#d5d9d1` (`rule`) | `#32403a` | dim | box lines |
| Primary accent / focus | `#23654e` (`forest`) | `#5ac98f` (`state-working`) | green | bold |
| Needs you / warning | `#724314` on `#f7e8ce` | `#f2b23e` (`state-needs-you`) | yellow | bold `[NEEDS YOU]` |
| In review | `#23654e` | `#6aaee6` (`state-in-review`) | cyan / blue | `[IN REVIEW]` |
| Fault / error | `#9d382a` (`error`) | `#e5645a` (`state-fault`) | red | bold `[FAULT]` |

   - Overrides are available via `/theme auto|paper|dark|ansi`, `INFINITE_THEME`, and `NO_COLOR`.
   - Every color state obeys `DESIGN.md`'s **State With Words** rule: every glyph pairs with a readable state label so `NO_COLOR` and colorblind users lose zero meaning.
   - Uses OSC 8 hyperlinks for Linear URLs and PR links, limited to `http`, `https`, and `mailto` addresses of at most 2,048 bytes, and OSC 52 for copy-to-clipboard (`y`) over both local terminals and SSH.
5. **Embedded Color Terminal Preview (`@xterm/headless`)**:
   - Reuses `@xterm/headless` (already a dependency in [packages/host/package.json](../../../packages/host/package.json#L20)) to convert live PTY output and snapshots directly into `CellGrid` cells, so Team member logs and Session terminal previews preserve full ANSI colors, cursor placement, and box drawing.

---

## 3. Workspace frame and responsive layout

Every view lives inside one stable outer frame so header height, rail boundaries, composer height, and status footer never jump when network status or poll ticks change.

```text
┌───────────────────────────────────────────────────────────────────────────────────────┐
│ ◆ infinite · prod-box · infinite        [1]Board [2]Decisions(3) [3]Swarm [4]Sess [5]Sys  ● live 14:22 │
├─────────────────────┬─────────────────────────────────────────────────────────────────┤
│ WORKSPACES          │ NEEDS YOU (2)                                                   │
│ ▸ infinite (bound)  │ ▸ ◉ Fix resize race on reconnect   mission  2/4  1 decision  4m │
│   all projects      │   ◉ Approve bash: npm run check    session  codex  cloud     1m │
│                     │                                                                 │
│ JUMP                │ WORKING (3)                                                     │
│ ◉ Decisions      3  │   ● Native CLI TUI foundation      team  P·S·●·I·C·R·D      12m │
│ ● Missions       2  │   ● Audit permission replay log    team  P·S·B·I·C·●·D  1w  28m │
│ ● Teams          3  │   ● Refactor draft persistence     session  claude  cloud    6m │
│ ● Sessions       4  │                                                                 │
│ ○ Goals          1  │ READY FOR REVIEW (1)                                            │
│                     │   ◎ Shard monolithic test suites   team  checked · reviewed  1h │
│ HOST                │                                                                 │
│ fuse   OK (18% day) │ ▸ Ended (14 collapsed · press Space)                            │
│ halt   off          │                                                                 │
│ perms  ready        ├─────────────────────────────────────────────────────────────────┤
│                     │ PREVIEW · Fix resize race on reconnect (mission · r4)           │
│                     │ Open decision (waiting 4m): Keep legacy HTTP fallback on 503?   │
│                     │ ★ Agent recommendation: Yes, retry at 250/500/1000 ms           │
│                     │ [a] Answer inline   [Enter] Open Mission   [s] Steer            │
├─────────────────────┴─────────────────────────────────────────────────────────────────┤
│ ╭─ Start Mission · infinite (Shift+Tab: Mission / Team / Session · @ to reference) ──╮│
│ │ ❯ _                                                                                ││
│ ╰────────────────────────────────────────────────────────────────────────────────────╯│
│ owner · cloud · 3 waiting · / commands · Ctrl+K palette · ? keys · q quit            │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

### Responsive breakpoints

| Terminal width | Layout behavior |
| --- | --- |
| `< 90` columns (compact) | Left rail hidden (`Ctrl+B` opens as overlay). Single primary pane. Preview or detail opens full-pane on `Enter` and closes on `Esc`. Top bar compacts tab labels (`[1]Brd [2]Dec(3) [3]Swm [4]Ses [5]Sys`). |
| `90` to `149` columns (standard) | Left rail hidden by default on detail views, toggleable via `Ctrl+B` (22 cols). Detail views use a top/bottom split (for example Blackboard list over Markdown Inspector) or focused master-detail. |
| `>= 150` columns (wide) | Persistent 24-column left rail plus side-by-side 2-pane workspace (list left 45%, live inspector or detail right 55%). |

### Alternate screen versus native scrollback

A multi-pane workbench requires the alternate screen (`\x1b[?1049h`) so live splits, floating pickers, and docked composers do not corrupt shell history. To keep scrollback ergonomics available:

- `y` copies the active message, diff, blackboard entry, or ID to the system clipboard via OSC 52.
- `Ctrl+Y` or `/pager` suspends the workbench cleanly and opens the active Brief, Transcript, or Entry body in `$PAGER` (`less -R`) for native search and selection.
- Exiting the workbench prints one compact receipt line on the normal screen (for example `Detached from team 8c21f0ab. Reopen: infinite team watch 8c21f0ab`) and never leaves stray ANSI state.
- Attaching to a live provider session (`t` or `/attach`) suspends Infinite's alternate screen and hands the terminal cleanly to the provider PTY or `--local-ui`. Pressing `Ctrl+]` returns to the exact workbench view, selection, and scroll position.

---

## 4. Surfaces and deep views

All five top-level workspaces and three deep inspectors share one navigation stack (`Esc` pops back one level; direct CLI entry such as `infinite team watch ID` starts at the deep view and `q` exits cleanly).

### Workspace `[1]`: Board (Home)

Replaces [board-cli.ts](../../../packages/host/src/board-cli.ts) with an interactive split-pane home fed by `GET /api/board` and `GET /api/project-groups`.

- **Columns preserved**: `Needs you` (`◉`), `Working` (`●`), `Ready for review` (`◎`), and collapsed `Ended` (`▪`).
- **Stable selection**: preserves row selection by `${item.kind}:${item.id}` across live updates (`reconcileBoardCursor`).
- **Live Preview Pane**: displays the selected item's open decision (with recommendation), host wait reasons, subtask progress, or recent activity without leaving the board.
- **Inline Actions**: `Enter` opens the Mission, Team, or Session Inspector inside the same TUI; `a` opens the inline decision answer card for the selected item; `s` focuses the composer targeting that item for steering; `Space` toggles collapsed Ended items.
- **Composer Modes (`Shift+Tab`)**: cycles between `Start Mission` (`POST /api/missions`), `Start Team` (`POST /api/teams`), and `Launch Session` (`POST /api/sessions` with provider picker), scoped to the active project. Uses pinned `requestId` submission so uncertain network results hold for explicit retry.

### Workspace `[2]`: Decisions (Unified Decision Queue)

Brings web `#/decisions` and mobile `/decisions` (`GET /api/decision-queue`) to the terminal using the exact state machine in [decision-queue-model.ts](../../../apps/web/src/decision-queue-model.ts).

```text
┌─ DECISIONS WAITING (3) ──────┬─ DECISION 1 OF 3 · waiting 4m ────────────────────────┐
│ ▸ 4m  team     Auth refactor │ Origin: infinite › Team "Auth refactor" (r3)          │
│   2m  session  codex · prod  │ Kind:   Team decision · single choice                 │
│   1m  mission  Billing sync  │                                                       │
│                              │ Should the token migration drop legacy cookie format  │
│                              │ in this PR or keep dual-read for one release?         │
│                              │                                                       │
│                              │ ★ Agent recommendation (not approval):                │
│                              │   Keep dual-read for one release                      │
│                              │                                                       │
│                              │   [1] ● Keep dual-read for one release  (recommended) │
│                              │   [2] ○ Drop legacy cookie format now                 │
│                              │   [3] ○ Pause and wait for schema audit               │
│                              │                                                       │
│                              │   [Enter] Submit selected option   [r] Pick rec       │
│                              │   [c] Custom answer                [o] Open source    │
└──────────────────────────────┴───────────────────────────────────────────────────────┘
```

Safety invariants enforced without exception:

1. **Two-step selection**: pressing `1` through `9` highlights an option and sends nothing. Pressing `r` highlights the agent's recommendation and sends nothing. Pressing `Enter` submits the highlighted choice with a pinned `requestId` and `revision`.
2. **Destructive prompt guard**: when `decision.kind === "session"` and the prompt is destructive, single number keys cannot select `accept` or `accept-always` options (matching the web client's click-only rule in [decision-queue-model.ts](../../../apps/web/src/decision-queue-model.ts#L109)). Accepting requires pressing `Shift+A` and typing `allow` into the confirmation prompt.
3. **Terminal-only prompts**: when `decision.terminalOnly === true`, inline submission is disabled and `[t] Attach Live Terminal` jumps straight to that session's PTY.
4. **Role enforcement**: `viewer` keys read the queue with submission disabled; `controller` keys cannot answer mission decisions (owner-only per [server.ts](../../../packages/host/src/server.ts#L1207)).
5. **Immediate stale lockout**: any failed refresh or overdue poll disables submission immediately. After 3 seconds of focused staleness, the pane dims and the fixed header slot reports the last fresh timestamp. If the selected decision's revision or options change while highlighted, selection resets and a notice instructs the user to review the latest state.

### Workspace `[3]`: Swarm (Agent-Centric Live View)

Ports [docs/swarm.md](../../swarm.md) to the terminal with three zero-refetch sub-views cycled via `v`:

- **Lanes (default)**: one row per live unit across the seven fixed stage columns (`PLAN`, `SCOUT`, `BUILD`, `INTEG`, `CHECK`, `REV`, `SHIP`). Each agent's state mark (`◉`, `◎`, `●`, `◐`, `◌`, `○`, `▪`, `◆`) sits in its role column beside wait-count pills (`2 waits`), `stall`/`spin`/`lim` tags, and measured cost (`$1.42+` when partial, a dash when unmeasured).
- **Wall**: responsive grid of fixed-size agent tiles showing role, model profile, state mark with word label, 10-second activity sparkline (`▁▂▃▄▅▆▇█`), current loud tool in flight, and cost.
- **Code Areas**: directory-level view of touched areas from `GET /api/projects/:id/graph/map`, `GET /api/teams/:id/context`, and `GET /api/sessions/:id/context`. Planned (`╌`), read/edit (`·`/`─`), and integrated (`━`) links stay separate, and agents without tool hooks carry the `no signal` label.
- **Always-visible Legend + Inspector Strip**: bottom strip keeps fixed height, displays the selected unit's top wait reason (or agent's live tool and stalled/spinner-only flags), and offers `[Enter]` to open the Team, Mission, or Session Inspector.

### Deep View: Team Inspector (`infinite team watch ID`)

Replaces [team-watch.ts](../../../packages/host/src/team-watch.ts) and [team-watch-board.ts](../../../packages/host/src/team-watch-board.ts) with an interactive split-pane inspector:

- **Fixed Header Band**: run ID, status, revision, branch, OSC 8 Linear link, 7-stage progress bar, ordered `WAIT REASONS` banner (when active), and `DECISIONS FOR YOU` callout (`a` answers inline without leaving the team).
- **Five Sub-Tabs**:
  - `[b]` **Board (Blackboard)**: master-detail split of typed entries synced incrementally via `syncBoardEntryCache` with periodic tail revalidation. Columns show `seq`, clock, authority badge (`[RECEIPT]`, `[CLAIM]`, `[OWNER]`), `kind`, author role, task, and short commit. `p` cycles kind filter, `f` toggles tail follow, `Enter` focuses or zooms the Markdown Detail Inspector (showing structured command/check output, acceptance criteria verdicts, changed paths, and supersession chains), `w` withdraws an entry (owner confirmation), and `o` jumps to the author member's live screen.
  - `[o]` **Overview & Tasks**: criterion outcome groups separating integrated tasks from provisional evaluator assessments (`DESIGN.md` honesty rule), task dependency list, and active roster with collapsed `Finished (N)` toggle and replacement links.
  - `[l]` **Live Agents**: horizontal member strip (`←`/`→` switches agent) over a real-color `@xterm/headless` live screen viewport and recent control events stream, plus `[t]` to attach full-screen.
  - `[s]` **Brief**: Jevcode repository brief with collapsible sections (`Summary`, `System Shape`, `Review First`, `What Changed`, `Check Evidence`, `Guidance for Agents`, `Gaps & Unknowns`), OSC 8 file links, `r` to request refresh when empty or failed, and the mandatory disclaimer (*"Generated reading of recorded activity and the repository. It is not completion or approval."*).
  - `[c]` **Checks & Usage**: verification check rounds, head commits, exit codes, command output tail, and per-member usage breakdown.
- **Docked Composer**: steers the team directly (`POST /api/teams/:id/steer` with `requestId` + `revision`) or runs team slash commands (`/pause`, `/resume`, `/continue`, `/cancel`, `/pull`, `/parallelism`, `/revoke-permissions`, `/revoke-routing`).

### Deep View: Mission Inspector (`infinite mission watch ID`)

Replaces [mission-watch.ts](../../../packages/host/src/mission-watch.ts) while retaining every verification and cursor-resync guarantee:

- Polls `GET /api/missions/:id/progress?cursor=...` with generation-scoped cursors (`mp1.<gen>...`) and displays the explicit `RESYNC NOTICE` banner on `host-restarted`, `history-evicted`, `retention-gap`, `cursor-ahead`, `invalid-cursor`, or `mission-mismatch`.
- **Left Pane**: coordinator `recorded` versus `worker` status, mission objective, open decisions (`a` answers inline), and selectable subtask DAG showing dependency links, repository, status, and verified child status (`resolveWatchChild`).
- **Right Pane**: selected subtask's active and earlier-attempt assignments (finished assignments collapse under `Finished (N)`), verification checks, and toggleable Child Blackboard Entries (`e`). Pressing `Enter` on a verified linked subtask pushes its **Team Inspector** onto the navigation stack (`Esc` returns to the Mission).
- **Docked Composer**: steers the mission (`POST /api/missions/:id/steer`) or runs `/pause`, `/resume`, `/cancel`, `/extend`.

### Workspace `[4]`: Sessions and Native Session View

Gives sessions a first-class terminal UI alongside direct provider passthrough:

- **Sessions List**: filterable by project, provider (`claude`, `codex`, `grok`, `opencode`, `antigravity`), status, and execution location (`cloud` vs `laptop` with checkpoint age). Shows short 8-char ID, title first (`DESIGN.md` **Title First Rule**), provider, status, and active control holder.
- **Session Detail Sub-Tabs**:
  - `[c]` **Chat**: structured messages from `GET /api/sessions/:id/messages`, explicitly badged as `transcript` or `recording`. Renders streaming Markdown, syntax-highlighted code blocks, unified diffs with subtle background tinting, and collapsible tool call blocks (`● Bash(npm run check)` / `⎿ 14 lines · Ctrl+O expand`).
  - `[t]` **Terminal Preview**: live color `@xterm/headless` screen fed by the duplex WebSocket (`/api/sessions/:id/terminal?snapshot=1`) in **monitor mode** by default. Viewing never claims an input lease or resizes another device's terminal.
  - `[f]` **Files**: cloud project file tree (`GET /api/projects/:id/files`) and bounded text preview (`GET /api/sessions/:id/file`, disabled honestly for hybrid laptop sessions per [server.ts](../../../packages/host/src/server.ts#L1675)).
  - `[s]` **Brief**: session repository brief (`GET /api/sessions/:id/summary?status=1`).
- **Receipt Slot and Zero-Latency Local Composer**:
  - A fixed 1-line receipt slot sits directly above the composer (`Delivered to terminal 14:22:09 · agent execution unconfirmed`).
  - Typing never waits on the network. Drafts persist encrypted within 200 ms through [client-draft-store.ts](../../../packages/host/src/client-draft-store.ts), scoped by `(origin, deviceKey, projectId, sessionId, runtimeId)`.
  - Uncertain sends lock that draft as read-only until the user inspects the terminal and explicitly presses `Ctrl+R` (mark unsent) or `Ctrl+X` (discard). That lock stops duplicate submissions.
- **One-Key Full Native Handoff (`Ctrl+G` or `/attach`)**:
  - Suspends the workbench cleanly and enters full interactive PTY (`attach()`) or `--local-ui` (Codex or OpenCode 1) with explicit control claim (`Ctrl+T` for takeover). Pressing `Ctrl+]` returns straight back to the Session View.

### Workspace `[5]`: System and Governance

Unifies host operations in five sub-tabs:

- `[r]` **Resources** (`GET /api/resources` every 2 s): CPU/memory/swap/network sparklines, state and workspace volume bars marking the scarcer dimension (bytes versus inodes), and per-session PID/CPU/RSS table.
- `[u]` **Usage & Cost** (`GET /api/usage`, `/api/usage/daily`, `/api/usage/projects`, `/api/usage/models`, `/api/usage/repair-loops`, `/api/usage/interrupted-tasks`): month totals (`≥` when unpriced), account balances (a dash when absent), 30-day block chart, and repair-loop / interrupted-task gauges.
- `[f]` **Fuse & Halt** (`GET /api/fuse`, `GET /api/halt`): spend-fuse ceilings and active halt scopes, with explicit owner confirmation sheets for engaging/releasing host or project halt (`POST /api/halt`, `POST /api/halt/release`) and closing a tripped fuse (`POST /api/fuse/close`).
- `[p]` **Permissions** (`GET /api/permissions/status`, owner-only `GET /api/permissions/log`): readiness status, delegated workspaces, live headless session coverage, and scrollable decision log with `--rejected` / `--raised` toggles plus owner actions (`reopen`, `unlock`, `mark --wrong`).
- `[k]` **Understanding**: browse visible workspaces, repository briefs, component catalog, and behavior check suites (`GET /api/understanding/...`), plus `/refresh`.

---

## 5. Interaction model, keybindings, and command layer

### Two-focus model (zero typing/navigation collisions)

| Focus state | Default in | Behavior |
| --- | --- | --- |
| **Navigation focus** | Board, Decisions, Swarm, Team/Mission Inspector, System | Single-key navigation (`j`/`k`/`↑`/`↓`, `h`/`l`/`←`/`→`, `1` to `5`, `Enter`, `a`, `p`, `f`, `o`, `v`, `y`, `q`). Press `i`, `/`, or `s` to enter the composer. |
| **Composer focus** | Session Chat, or after `i`/`/`/`s` anywhere | All printable keys edit the local multi-line buffer with cursor movement, word jumps (`Alt+B`/`Alt+F`), `Ctrl+A`/`Ctrl+E`/`Ctrl+W`/`Ctrl+U`, `Shift+Enter` or `Ctrl+J` for newline, and `Enter` to submit. Press `Esc` to return to Navigation focus. |

### Global bindings (active in both focus states)

| Key | Action |
| --- | --- |
| `Ctrl+K` or `Ctrl+P` | Open fuzzy **Command Palette** (views, actions, sessions, missions, teams, projects, themes) |
| `Ctrl+1` .. `Ctrl+5` | Switch directly to Board, Decisions, Swarm, Sessions, or System |
| `Ctrl+B` | Toggle left workspace rail |
| `Ctrl+O` | Expand or collapse selected tool output, diff hunk, or entry detail |
| `Ctrl+G` | Hand off to full native provider PTY / `--local-ui` (when inside a Session or Team Member) |
| `Ctrl+Y` | Open current Brief, Transcript, or Entry in `$PAGER` |
| `Ctrl+C` | Cancel overlay or clear non-empty composer; press twice on empty composer to quit (never kills remote cloud agents) |
| `?` | Toggle contextual keybinding cheat sheet (Navigation focus) |

### Floating composer pickers

- **Slash menu (`/`)**: typing `/` at position 0 opens a fuzzy-filtered popup anchored directly above the composer showing syntax, role eligibility, and description:
  - Navigation: `/board`, `/decisions`, `/swarm`, `/sessions`, `/system`, `/usage`, `/resources`, `/permissions`, `/understand`
  - Creation & attachment: `/mission`, `/team`, `/claude`, `/codex`, `/opencode`, `/grok`, `/antigravity`, `/attach`, `/local-ui`, `/resume`
  - Run controls (contextual): `/steer`, `/pause`, `/resume`, `/continue`, `/cancel`, `/extend`, `/pull`, `/brief`, `/halt`, `/fuse`
  - Client settings: `/theme`, `/mouse`, `/pager`, `/copy`, `/keys`, `/quit`
- **Entity & file picker (`@`)**: typing `@` opens an inline fuzzy picker for projects (`@project:`), sessions (`@session:`), teams (`@team:`), and cloud repository files (`@file:` via `GET /api/projects/:id/files`).

---

## 6. Live sync, freshness, and safety state machines

### Hybrid SSE and bounded polling (`LiveSyncEngine`)

1. Opens one authenticated SSE stream to `GET /api/events?topics=sessions,teams` (appending `session/<id>` only while viewing a session, staying well under the host's 16-topic limit in [server.ts](../../../packages/host/src/server.ts#L1483)).
2. Triggers immediate targeted refetches when matching SSE updates arrive, which removes idle polling for sessions and teams.
3. Polls endpoints not yet emitted on `/api/events` on bounded intervals:
   - `GET /api/decision-queue`: every 1.8 s while Decisions is visible, every 10 s in the background for the top-bar badge count (identical to [docs/swarm.md](../../swarm.md#L243)).
   - `GET /api/board`: every 2 s while Board is visible (coalesced with SSE team/session updates).
   - `GET /api/missions/:id/progress?cursor=...`: every 1.8 s while Mission Inspector is visible.
   - `GET /api/teams/:id/entries`: incremental cursor sync via `syncBoardEntryCache` with tail revalidation every 5 ticks.
   - `GET /api/resources`: every 2 s only while System -> Resources is active.
4. **Optional Phase 5 host enhancement**: extend `/api/events` with `decisions` and `board` topics advertised under `/api/me` capabilities, with automatic fallback to polling on older hosts.

### Focus-aware freshness state machine

Mirrors [apps/web/src/live-refresh.ts](../../../apps/web/src/live-refresh.ts) and [DESIGN.md](../../../DESIGN.md#L339):

```mermaid
stateDiagram-v2
  [*] --> Connecting
  Connecting --> Live : initial fetch ok
  Connecting --> Stale : initial fetch error
  Live --> DegradedGrace : fetch error or SSE drop (mutations lock immediately)
  DegradedGrace --> Live : refresh ok within 3s
  DegradedGrace --> Stale : 3s elapsed while terminal focused
  Stale --> Live : refresh ok
  Live --> Blurred : CSI O (terminal unfocused)
  Blurred --> Live : CSI I (terminal refocused) + immediate resync
```

- **Fail-closed mutations**: entering `DegradedGrace` disables all submit, answer, and control actions immediately.
- **No flicker or layout jump**: cached data stays rendered in place; the 3-second stale timer pauses while the terminal is unfocused (`CSI O`) and resets on focus (`CSI I`) with an immediate refresh. After 3 focused seconds, the fixed top-bar status slot transitions from `● live` to `▲ stale · last 14:22:08` and mutating surfaces dim without shifting any line.

### Idempotent mutation and receipt guard (`IdempotentActionStore`)

- Every mutating request allocates a `requestId` UUID before dispatch and records `{ targetKey, revision, payload, requestId, state: "in-flight" }`.
- On HTTP `4xx`, the pending entry clears and the host's exact error prints in the fixed status slot.
- On network error, socket close, or timeout, state transitions to `"uncertain"`. The workbench **never retries automatically**. It locks editing for that target and displays `Delivery unconfirmed (req 9a1f...) · Enter retries exact request · Esc cancels after review`.
- Pressing `Enter` retries with the exact same `requestId` and pinned `revision`.

---

## 7. Package layout and integration plan

```text
packages/tui/
  package.json                    # @infinite/tui (pure TS, zero native deps)
  src/
    index.ts                      # runWorkbench(options) public entry
    terminal/
      guard.ts                    # TerminalSessionGuard (raw, alt-screen, Kitty, mouse, focus, suspend)
      probe.ts                    # OSC 11 background luminance + color depth detection
      clipboard.ts                # OSC 52 copy
    render/
      cell.ts                     # CellGrid, grapheme width (Intl.Segmenter + wcwidth)
      diff.ts                     # Differential ANSI emitter + DEC 2026 sync output
      layout.ts                   # Flex/split responsive layout solver (90 / 150 breakpoints)
      markdown.ts                 # Streaming Markdown, code blocks, diff hunks -> styled lines
      xterm-pane.ts               # @xterm/headless buffer -> CellGrid adapter
    input/
      decoder.ts                  # Kitty CSI u, modifyOtherKeys, legacy, SGR mouse, DEC 2004, DEC 1004
      keymap.ts                   # Two-focus dispatcher + contextual key hints
    theme/
      tokens.ts                   # DESIGN.md Warm Paper Light, Forest Instrument Dark, ANSI 16, NO_COLOR
    state/
      store.ts                    # Pure reducer state tree + navigation stack
      sync.ts                     # LiveSyncEngine (SSE + bounded pollers + 3s focus-aware freshness)
      actions.ts                  # IdempotentActionStore (requestId, revision pinning, uncertain hold)
      composer.ts                 # Multi-line buffer, cursor/word editing, paste pills, localDraftStore bridge
    views/
      frame.ts                    # Top bar, toggleable rail, docked composer, status footer, overlays
      palette.ts                  # Ctrl+K command palette + / slash menu + @ fuzzy picker
      board.ts                    # [1] Board + preview pane
      decisions.ts                # [2] Decision Queue (shared decision-queue-model semantics)
      swarm.ts                    # [3] Swarm (Lanes / Wall / Code Areas)
      team.ts                     # Deep Team Inspector (Board / Overview / Live Agents / Brief / Checks)
      mission.ts                  # Deep Mission Inspector (Subtask DAG / Child Entries / Resync banner)
      sessions.ts                 # [4] Session List + Session Chat / Terminal / Files / Brief
      system.ts                   # [5] Resources / Usage / Fuse & Halt / Permissions / Understanding
    testing/
      virtual-terminal.ts         # Headless terminal oracle for deterministic layout & ANSI tests
```

### CLI integration points

- [packages/host/src/client-entry.ts](../../../packages/host/src/client-entry.ts): when `argv.length === 0` and both `stdin` and `stdout` are TTYs (and client config exists), launch `runWorkbench({ initialView: "board" })`; otherwise print help text as today. If unpaired in a TTY, show a compact guided pairing hint rather than a 90-line dump.
- [packages/host/src/client.ts](../../../packages/host/src/client.ts): add `decisions`, `swarm`, and `open` commands; route TTY `board`, `team watch`, and `mission watch` into `runWorkbench(...)` via dynamic `import("@infinite/tui")`. Keep non-TTY and `--json` paths on their existing pure-text/JSON renderers so scripts and tests never break.
- [scripts/install-client.mjs](../../../scripts/install-client.mjs): esbuild bundles `@infinite/tui` automatically into `client-entry.js` with zero extra runtime files or native build steps.

---

## 8. Verification strategy (cloud runner and seeded simulator)

All verification runs on InfiniteBox via `npm run check` or `python3 scripts/cloud-check.py`:

1. **Deterministic layout and rendering tests (`tests/tui-render.test.ts`)**:
   - Feeds `VirtualTerminal` across `60x20`, `80x24`, `110x32`, and `160x48` viewports in Warm Paper Light, Forest Instrument Dark, ANSI 16, and `NO_COLOR`.
   - Verifies East Asian wide characters and emoji never break column borders, DEC 2026 frames emit only changed cells, and transient poll failures cause zero line shifts.
2. **Seeded TUI state-machine simulator (`tests/tui-workbench-sim.test.ts`)**:
   - Generates interleaved keystrokes, chunked Kitty/paste sequences, terminal resizes, focus/blur events, SSE drops, stale timers, decision mutations, revision conflicts, and uncertain HTTP failures from a printed seed.
   - Asserts invariants after every step (with one deliberate mutation per invariant that the simulator must catch):
     - Uncertain mutations never auto-retry and always retain their original `requestId` on manual retry.
     - Single number keys never accept a destructive session prompt.
     - Stale or failed feeds immediately disable mutation submission; visual dimming waits for 3 focused seconds.
     - Encrypted drafts never disappear on disconnect, control loss, or terminal resize.
     - `TerminalSessionGuard` always leaves all terminal modes clean on exit, abort, or child handoff.
3. **Real PTY end-to-end tests (`tests/tui-pty.test.ts`)**:
   - Runs the esbuild-bundled `client-entry.js` inside `node-pty` against a mock Infinite host, testing `Shift+Enter` newline versus `Enter` submit, collapsed bracketed paste, `Ctrl+K` palette, inline decision answering, `Ctrl+]` round-trip into a live PTY session and back, and clean terminal restoration on `SIGINT`.
4. **Local typing latency check**:
   - Measures keystroke-to-frame-flush p95 under a simulated 1,000 ms network RTT, targeting `< 8 ms` p95 (with zero outgoing network requests while typing).

---

## 9. Phased rollout

1. **Phase 1: `@infinite/tui` core engine.** Build `CellGrid`, the DEC 2026 diff emitter, the input decoder (Kitty, mouse, paste, focus), `TerminalSessionGuard`, adaptive themes, the multi-line composer with `localDraftStore`, and `VirtualTerminal` tests.
2. **Phase 2: Workbench shell, Board `[1]`, and Decisions `[2]`.** Wire bare `infinite` launch, `infinite board`, `infinite decisions`, the `Ctrl+K` palette, `/` and `@` popups, `LiveSyncEngine`, `IdempotentActionStore`, and the seeded state-machine simulator.
3. **Phase 3: Team and Mission split-pane inspectors.** Replace `team-watch-board.ts` and `mission-watch.ts` TTY loops with full Blackboard + Markdown Detail, Overview, `@xterm/headless` live member screens, Jevcode Brief, inline steering and answering, and Mission-to-Subteam drill-down.
4. **Phase 4: Swarm `[3]` and Session Workbench `[4]`.** Add Swarm Lanes/Wall/Code Areas, Session Chat (Markdown, collapsible tool calls, delivery receipts), live terminal monitor preview, Files browser, and zero-flicker `Ctrl+G` / `Ctrl+]` handoff to full PTY and `--local-ui`.
5. **Phase 5: System `[5]` and optional push topics.** Add Resources, Usage/Cost, Fuse & Halt, Owner Permissions Log, Workspace Understanding, and optional `decisions` and `board` SSE topics on `/api/events`.

## 10. Accepted architecture decisions

1. **Implementation runtime**: Pure TypeScript `@infinite/tui` with zero native dependencies, bundled into the single-file esbuild CLI and sharing host/web TypeScript contracts.
2. **Bare `infinite` entrypoint**: Launches the workbench when `stdin` and `stdout` are paired TTYs, while keeping `infinite --help` and non-TTY stdout unchanged.
3. **Default session entry from the workbench**: Opens sessions on Chat + Live Terminal preview, with `Ctrl+G` handing off cleanly to full raw PTY or `--local-ui`.
4. **Repository spec persistence**: Tracked under `docs/superpowers/specs/2026-12-16-native-cli-tui-design.md`.
