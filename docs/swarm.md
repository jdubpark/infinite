# Swarm view

> **Scope note:** This page documents the **web Swarm visualization** (`#/swarm`, `#/swarm/hive`, `#/swarm/wall`, `#/swarm/graph`), its board drawer, its links into the **Team Run Inspector** (`#/teams/:id`) and **Mission Inspector** (`#/missions/:id`), and the **Decision Queue** (web `#/decisions` and mobile `/decisions`). For multi-agent orchestration lifecycles, mission-to-subteam scheduling, and the Blackboard, see [System Architecture](architecture.md#orchestration-stack-and-state-machines), [Teams](teams.md#team-runs), [Missions](missions.md), and [Blackboard and member entry tools](teams.md#blackboard-and-member-entry-tools).

The Swarm view is the web client's landing page. It shows the agents on the
active machine: how they are organised into teams and missions, what each one
is doing now, and which parts of the code they are working in. The canvas is
read-only. Every mark opens the existing session or team page, where answers
stay. The board drawer is the one place in the view that sends anything: an
owner or controller can steer a standalone team run from it.

The phone shows the same host by project and workspace. The Swarm view shows
it by agent.

## Views

One model feeds four views. Switching between them does not refetch.

| View | Route | Shows |
| --- | --- | --- |
| Hive | `#/swarm/hive` | One hexagonal cluster per swarm: a coordinator or team hex at the centre, its workers around it, and a solo cluster for solo sessions and Sprite 2 threads. |
| Lanes | `#/swarm` | One row per team run on seven fixed stage columns: plan, scout, build, integrate, check, review, ship. Agents sit on the stage of their role. |
| Wall | `#/swarm/wall` | One fixed-size tile per agent: role, model, state, activity, tool in flight, cost. |
| Graph | `#/swarm/graph` | Every live swarm beside the code areas its agents touched, with links between them. |

Cost counts measured usage only. A cost ends in `+` when some agents of that
run, mission, or the solo group have no usage data, and a dash replaces it when
no measured usage gives a figure.

Controls float above the canvas as glass: the vitals strip, the view switch,
the board toggle, the focus toggle, the legend, and the inspector. The `f` key
hides the sidebar for wallboard use. Escape clears the selection.

## Hive

The Hive draws each live swarm as a cluster of pointy-top hexagons on an axial
grid.

- A team run puts its team hex at the centre. The team hex shows the title,
  status, and current-revision checks as passed/failed/running.
- A mission puts its coordinator at the centre of the first cluster, with
  queued or blocked subtasks that have no team yet as dashed hexes around it.
  Each subteam gets its own cluster on a larger hexagonal lattice around the
  coordinator cluster, sized so that no two clusters overlap.
- Solo sessions and Sprite 2 threads share a solo cluster. A Sprite that is
  asleep or still forking stays in this cluster even when its session is not
  running.

Workers fill rings around their centre in spiral order. The order depends on
task, role, and member ID, so workers on one task sit next to each other.
Positions depend only on topology: a change of state, health, or cost moves
nothing. Adding or removing a member can move hexes.

Each worker hex carries a mascot keyed by role and model family. The head shape
names the family: Claude, Codex (including Astra), Gemini (including Neon and
Hydrogen), OpenCode, Grok, or other. The badge under the head names the role.
Mascots are flat SVG shapes. They are hidden from assistive technology where
the hex already carries the role and model as text, and labelled with a
`<title>` where they stand alone, as in the inspector.

The outer hex stroke encodes authority and health. Its colour follows the
agent state. Its width follows authority: the mission coordinator is widest,
then strong-tier members, then light-tier members. Its dash pattern follows
health, with the same word shown in the hex: long dashes for `stalled`, dots
for `spinner-only`, and a dash-dot pattern for `provider-limit`.

A hex replays a short settle animation when its state, health, or honesty mark
changes. The animation uses only `transform` and `opacity`, runs once, and runs
only under `prefers-reduced-motion: no-preference`. Nothing in the Hive
animates while the swarm is idle.

### Honesty rings

The Hive separates what an agent says from what the host recorded.

- **`[agent claim]`**: a member reported its work, but the run lacks an
  approved independent review or a passing check receipt for the current
  revision. The hex gets a dashed inner ring and the `[agent claim]` tag.
  Reported delivery, evaluator, and reviewer members always keep this mark.
- **`[host receipt]`**: the outer perimeter turns solid forest green only when
  both hold for the current revision. First, the run's review verdict is
  `approved`. A `ready-for-review` or `merged` status alone does not count.
  Second, at least one non-setup check passed, and no check failed, is running,
  or was interrupted. Only reported implementers and integrators get this mark.
  The team hex of such a run gets the same perimeter and tag.

Neither mark infers completion from an idle terminal. A run that is merely
quiet gets neither.

### Habitat capsules

A habitat capsule says where an agent runs. Swarm headers show the distinct
habitats of their agents, and the inspector shows the capsule of the selected
agent.

| Capsule | When | Shows |
| --- | --- | --- |
| InfiniteBox | The session runs on the persistent host. | `InfiniteBox` |
| Sprite 2 | The session runs in a Sprite. | `forking`, `awake` with a `:8080` preview link, `zzz · $0/hr` when warm or cold, or `held`. |
| Laptop | The session or host runs on a laptop. | `Laptop`, with a dashed outline when the machine is not always on or the session is offline. |

The preview link appears only for an awake Sprite whose preview URL starts with
`http://` or `https://`.

## Board drawer

The `board` toggle opens a drawer at the right of the canvas. The drawer polls
only while it is open, every five seconds, for at most six live team runs.

### Timeline scrubber

A native range input walks the swarm's milestones in time order. Each position
is one frame: `brief-posted`, `sprite-forked`, `mention`, `prompt-opened`,
`account-rotated`, `sprite-slept`, `check-receipt`, or `verdict`. Frames come
from the team list (brief and review verdict), sessions (Sprite forks and
sleeps, open prompts), and Blackboard entries (`contract` entries, host check
receipts, reviewer reports, and entries that mention a member). A host that
serves `GET /api/swarm/timeline` adds its frames, including account rotations.
An older host that answers `404` or `403` is asked once and then skipped.
The drawer drops a host frame whose kind or authority it does not know, keeps
only `http:` and `https:` preview URLs and same-origin screenshot paths, and
shows every `verdict` frame as `[agent claim]`.

Moving the scrubber selects the frame's agent or team in the inspector and
limits the drawer to what had happened by that time. The **Live** button
returns to the newest frame. The input announces the frame kind, time,
authority, and summary through `aria-valuetext`.

### Overview and board

- **Objective**: the selected run's `objective`, or its title on a host that
  does not send one.
- **Edited files**: pills from the run's reported `changedPaths`, files the
  context endpoint observed being edited, and files named by frames. A pill
  opens the editing session when it is known, and the team page otherwise.
- **Screenshots**: awake Sprite previews, and frames that carry a screenshot
  or preview URL.
- **Board**: the run's Blackboard entries in sequence order. Each entry shows
  `[host receipt]`, `[agent claim]`, or `[owner]` from its recorded authority,
  and highlights `@mentions`. A `New` divider marks the first entry after the
  last one seen in this browser.

The steering form sends `POST /api/teams/:id/steer` with the run's current
revision. A worker picked from the mention list is prefixed as `@memberId`;
the pick resets when that worker leaves the run or another run is selected.
The request ID is derived from the run, revision, and text. After an
unconfirmed delivery the drawer keeps that request, so sending the same text
again replays it even if the run has since moved to a new revision. The host
refuses a stale revision with `stale-team-revision`, and the drawer then asks
for a refresh; other refusals show the host's message. The form is disabled
when the host feed is stale, for viewers, for mission-managed and goal-owned
runs, for runs with a delivery receipt, and for runs that are merged,
cancelled, delivering, or ended with no change.

## Swarms, units, agents

- A **swarm** is a mission with its coordinator and subteams, a standalone
  team run, or the `solo` group of running sessions that belong to no team.
- A **unit** is one team run.
- An **agent** is a team member, a mission coordinator, or a solo session.

A unit is **live** while it works, waits for input, is paused, or still has an
agent that is queued, working, waiting, or holding a prompt. Other runs are
**quiet** and collapse to one row. A quiet run inside a live mission keeps its
place in that mission. Runs of swarms with nothing live move to a quiet group,
where each stays for 72 hours after its host-recorded `lastActivityAt`
timestamp (falling back on legacy hosts to the latest time its agents started,
acted, or reported, or its creation when none did), and at most 12 are shown.
Routine no-op saves on settled runs leave both `updatedAt` and `lastActivityAt`
unchanged. Vitals count agents of live swarms only.

Rows keep their order between polls. Live swarms are ordered by creation time,
newest first, with the solo group last. A swarm that starts waiting on a
person keeps its row; its marks and the vitals carry that.

## Agent states

Shape and colour carry the state together. The legend is always visible.

| State | Mark | Meaning |
| --- | --- | --- |
| needs you | ringed disc with a mark | A provider prompt that a person must answer. |
| in review | ringed disc | A provider prompt the permission reviewer is handling under the run's delegation. |
| working | filled disc | The host observed the agent working. |
| waiting | half disc | Running, with a finished turn or no activity. |
| queued | dashed outline | Not started. |
| reported | hollow disc | The agent sent its report. This is the agent's claim. |
| stopped | small square | The agent's process stopped. |
| fault | diamond | The runtime is unavailable or its recording failed. |

"Needs you" follows the same ownership rule as the phone. The count of work
waiting on a person adds open team decisions outside missions and open mission
decisions, so a run can wait on its owner while no agent holds a prompt.

No mark records completion, approval, or a merge. "Merge reported" is the
delivery agent's report.

## What the Wall observes

- **Activity** is observed in the page. Each poll records whether an agent's
  last-activity time advanced, in ten-second buckets over five minutes. It
  starts empty when the page opens.
- **Tool** is the loud tool the host reports as in flight. Reads and other
  quiet tools never appear, and the slot empties when a tool ends.

## Wait reasons, stalled, and spinner-only indicators

The host computes ordered wait reasons for non-paused, non-terminal team runs
(`packages/host/src/team-wait-reasons.ts`) and projects them on `GET /api/teams?view=list`
(`packages/host/src/team-list.ts`), capped at 16 ordered wait reasons per run
with whitespace-collapsed summaries truncated at 240 characters, alongside member
liveness fields (`stalledAt`, `spinnerOnlySince`, `pendingLimit`).

Wait-reason kinds are ordered from highest actionability to structural waits:

| Kind | Meaning |
| --- | --- |
| `owner-decision` | An open team decision on the active revision waits for an answer. |
| `provider-prompt` | A provider prompt is waiting for owner response or permission coordinator review. |
| `stalled` | An active unreported member stalled without substantive activity and is stopping. |
| `spinner-only` | An active unreported member shows spinner or status redraws without substantive screen changes. |
| `provider-limit` | A corroborated provider limit or member `pendingLimit` holds new or current work. |
| `worker-slot` | Ready tasks, scouts, or queued members are waiting for an available worker or session slot. |
| `dependency` | Pending tasks are waiting on upstream `dependsOn` tasks to integrate. |
| `integration-order` | A reported implementer is waiting to integrate behind earlier tasks in plan order. |
| `linear-sync` | Linear issue tracking confirmation is pending or retrying. |

Swarm views render these indicators consistently from the same host projection:

- **Lanes**: each live unit label displays a wait-count pill (`1 wait` / `N waits`,
  with all summaries on hover), and agent mark titles append `provider limit`,
  `stalled`, or `spinner-only` when set.
- **Wall**: standalone team headers and mission subteam sections display wait
  badges (`1 wait` / `N waits`), and each agent tile shows compact `lim`,
  `stall`, `spin`, and `earlier` tags.
- **Swarm Inspector (bottom bar)**: selecting a unit shows `wait N` with the
  highest-priority wait-reason summary (all summaries on hover) and a `team`
  link; selecting an agent shows `stalled` and `spinner-only` flags alongside
  `session` and `team` links.

## Team Run and Mission Inspectors

Swarm stays read-only and routes into dedicated detail views when you open a
unit or mission:

- **Web Team Run Inspector (`#/teams/:id`)**: clicking `team` in the Swarm
  inspector or double-clicking a unit title opens `TeamDetail`
  (`apps/web/src/teams.tsx`), composed of `TeamOverview` and
  `TeamEvidenceBoard`. `TeamOverview` separates task integration progress and
  criterion outcome groups from provisional criterion assessments and reviewer
  acceptance claims, lists ordered host wait reasons (`Why this run is waiting`)
  with `Logs`, `Entries`, and `Session` actions plus `Stalled since` /
  `Spinner-only screen since` member flags, and collapses finished or prior
  attempts under a `Finished (N)` toggle with replacement links. The `Board`
  tab (`TeamEvidenceBoard`, deep-linkable at `#/teams/:id/entries/:entryId`)
  filters Blackboard entries, distinguishes `Host receipt`, `Agent claim`, and
  `Owner direction` authority, and navigates supersession chains. See
  [Teams](teams.md#team-runs) and [Blackboard and member entry tools](teams.md#blackboard-and-member-entry-tools).
- **Web Mission Inspector (`#/missions/:id`)**: clicking a mission title in
  Lanes or a held mission row opens `MissionPage` (`apps/web/src/missions.tsx`,
  `apps/web/src/mission-inspector/MissionInspector.tsx`). It polls
  `GET /api/missions/:id/progress` using a generation-scoped cursor
  (`mp1.<generation>.<missionId>.<instance>.<sequence>`), surfaces a
  resync banner (`MissionResyncBanner`) on `host-restarted`, `history-evicted`,
  `retention-gap`, `cursor-ahead`, `invalid-cursor`, or `mission-mismatch`,
  separates recorded state from live worker status, compacts finished subteam
  assignments under `Finished (N)`, and lets paired viewers inspect child subteam
  Blackboard entries or open a child team directly. See [Missions](missions.md).

## Code context in the Graph view

The Graph view is layered from left to right: mission hub, unit hubs, agents,
touched code areas, and their neighbours. It draws the code context in use:
each touched directory and its closest neighbours in the code graph, one block
per project, in path order. It never draws symbols or source text. Positions
depend only on which nodes exist, so a state change moves nothing.

An agent's links to code come from three sources. They are drawn differently
and never merged.

| Link | Source | Drawn |
| --- | --- | --- |
| planned | The paths the team plan gave the agent's task. | dashed |
| read, edit | File paths in the agent's recorded tool inputs. | dotted, thin solid |
| integrated | The paths the host read from Git for the task's integrated change. | heavy solid |

Observed tool inputs show what an agent's tools were pointed at. They do not
show that the agent understood or used the content, and an observed edit is
not a landed change.

An agent has `no signal` until the host has read a tool input that a provider
hook recorded for its session. The legend counts those agents. Each one says
so on hover, and its role is underlined with dots; a mission coordinator has
no role label, so it shows this on hover only. That is the case when the
provider's hooks are off (Codex hooks are off by default), when the session
was started with native arguments or in the native UI, before the agent's
first tool call, while the host is still reading a long journal, when the
session has no host journal or its journal cannot be read, and until the page
has an answer from the host. Agents of providers other than Claude Code and
Codex always have no signal. The mark describes what the host has seen, not
what the agent did, and such an agent keeps its planned and integrated links.

The code map comes from the repository graph checkpoints described in
[repository graphs](repository-graphs.md). The view reads each project's
shared graph lane. Without a code map the view derives areas from touched
paths and marks `code graph off`. A mission coordinator's touches are not
drawn, because a coordinator belongs to no single project.

## Host endpoints

All four are `GET`, open to every paired role, and admitted over the relay.

| Endpoint | Returns |
| --- | --- |
| `/api/teams?view=list` | Bounded team list projection (capped at 16 ordered wait reasons / 240-char summaries and member liveness fields). |
| `/api/projects/:id/graph/map?lane=` | The directory-level code map for a project lane. |
| `/api/teams/:id/context` | Touched files per member of a team run. |
| `/api/sessions/:id/context` | Touched files for one session. |

The board drawer also uses these endpoints while it is open:

| Endpoint | Use |
| --- | --- |
| `GET /api/teams/:id/entries?since=&limit=50` | Blackboard entries for the board and timeline, paged by sequence cursor. |
| `GET /api/swarm/timeline` | Optional milestone frames. A `404` or `403` turns it off for the drawer. |
| `POST /api/teams/:id/steer` | Owner or controller direction for a standalone run, fenced by revision. |

`/api/me` reports `capabilities.swarmContext` on a host that serves the three
code-map and context endpoints (`/api/projects/:id/graph/map?lane=`,
`/api/teams/:id/context`, `/api/sessions/:id/context`) — not
`/api/teams?view=list`, which is always available — along with
`providerCapabilities.<provider>.observesToolInputs` so clients derive
tool-input observability from host metadata rather than hardcoded provider IDs.
On an older host the Graph view draws the swarm without a code map or observed
touches.

The touch index is in memory, incremental, and bounded: eight journal reads
per session per request, four sessions read at a time across the host, 300
files per session, 256 sessions. When the index is full of sessions that are
still being read, a further session is answered with `complete: false` and no
files, and is admitted on a later request. Shell commands are read
conservatively: only words written literally in the command count, and a
command the recorder cut short counts for nothing. The index is rebuilt on
demand after a restart. The
view asks for team context every five seconds and for at most twelve solo or
coordinator sessions per cycle, walking a longer list in turn. Each request
stands alone; while one fails the legend shows `context stale` and the last
received context stays drawn. The flag clears when that request answers again
or its team or session leaves the view.

## Limits

- The active machine only.
- The timeline covers what the host still reports. It does not replay terminal
  output.
- The only control is the board drawer's steering form.

## Decisions view

A separate route, `#/decisions`, shows what waits on a person: session
prompts, team decisions, and mission decisions from `GET /api/decision-queue`,
one at a time, oldest first. The sidebar says how many wait.

- An option is selected first and sent second. A number key or a click
  selects. Enter or the submit button sends. The `r` key selects the agent's
  recommendation and sends nothing.
- The recommended option is listed first. An approval question keeps its own
  order: approve first, deny second.
- A destructive session prompt takes an accepting option from a click only,
  not from a number key.
- Answers go through the existing session, team, and mission routes, so the
  same roles, control lease, and revision checks apply. A viewer reads the
  queue and cannot answer. Only the owner answers a mission decision.
- A prompt that only its terminal can answer links to that session's terminal.
- The view reads the queue every 1.8 seconds while it is open, and every 10
  seconds otherwise for the sidebar count. The last queue the host reported
  stays on screen while a read is in flight or fails.
- The queue takes answers only while it is the host's current answer. A
  failed read turns answers off at once. So does a read that has not come
  back three seconds after it was due. After about three seconds without a
  current queue, the decision dims, a notice says since when the queue has
  not refreshed, and the sidebar shows no count.
- Time in a hidden tab does not count toward that notice. A tab that returns
  asks for a new read at once and takes no answers until one lands. If a read
  from before is still in flight, the new one starts when that one settles.
  The notice shows only if no read lands within three seconds of the return.
- A decision answered here leaves the queue at once. If the fifth read after
  the answer still lists it, it shows again.
- A decision that leaves the queue while it is on screen is reported as no
  longer in the queue. The view does not say that it was answered, because
  the queue does not say why it left.
- A host without the queue route gets one line that says the queue is not
  available there. The same line replaces the last queue if the host stops
  serving the route.

The phone app provides the same oldest-first Decision Queue at `/decisions`
(`apps/mobile/src/features/queue/DecisionQueueScreen.tsx`), entered from a
"Decisions" row with a live count on the Board (hidden when the host returns
`404` for `/api/decision-queue`). It applies the same role, offline, refocus,
swap-guard, and five-read restore rules as the web queue, sends team and
mission answers once with their `requestId` and `revision` (reusing both on
retry), and for session prompts that require input control offers explicit
"Take control" or "Take over" buttons rather than claiming control silently.
Answers use the existing allowlisted session, team, and mission routes, so the
remote relay gains no new route.
