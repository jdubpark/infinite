# Swarm view

> **Scope note:** This page documents the Swarm model that `@infinite/attention/swarm` builds for the phone app and the CLI, the host endpoints behind it, and the **Decision Queue**. The Mac app's Swarm sidebar builds its own index from the same host team list. Each client orders and formats its rows in its own way, and this page does not specify that presentation; see [CLI](cli.md) and [Infinite Desktop](desktop.md). The web Swarm visualization that this page first described was removed with the web client on 2026-12-22. For multi-agent orchestration lifecycles, mission-to-subteam scheduling, and the Blackboard, see [System Architecture](architecture.md#orchestration-stack-and-state-machines), [Teams](teams.md#team-runs), [Missions](missions.md), and [Blackboard and member entry tools](teams.md#blackboard-and-member-entry-tools).

A Swarm view shows the agents on the active machine: how they are organised
into teams and missions, what each one is doing now, and which parts of the
code they are working in. The Board shows the same host by project and
workspace. A Swarm view shows it by agent.

Cost counts measured usage only. The model reports how many agents of a run,
a mission, or the solo group have no usage data, and a client marks such a
cost as a lower bound. The phone writes `≥` before it. A swarm with no
measured usage has no cost figure.

## Swarms, units, agents

- A **swarm** is a mission with its coordinator and subteams, a standalone
  team run, or the `solo` group of running sessions that belong to no team.
- A **unit** is one team run.
- An **agent** is a team member, a mission coordinator, or a solo session.

A unit is **live** while it works, waits for input, is paused, or still has an
agent that is queued, working, waiting, or holding a prompt. A blocked team
outside a mission and a goal is also live, and it waits on its owner, even when
none of its agents runs. It shows the block reason that the host recorded. A
blocked team of a mission or a goal is shown through its mission or goal. Other
runs are **quiet**. A quiet run inside a live mission keeps its
place in that mission. Runs of swarms with nothing live move to a quiet group,
where each stays for 72 hours after its host-recorded `lastActivityAt`
timestamp (falling back on legacy hosts to the latest time its agents started,
acted, or reported, or its creation when none did), and the model keeps at most 12.
Routine no-op saves on settled runs leave both `updatedAt` and `lastActivityAt`
unchanged. The model's totals count agents of live swarms only.

The model lists live swarms by creation time, newest first, with the solo
group last. The phone and the CLI reorder that list for their own views.

## Agent states

| State | Meaning |
| --- | --- |
| needs you | A provider prompt that a person must answer. |
| in review | A provider prompt that the host does not leave to you now: the permission agent or the run's coordinator reviews it. The host sends this answer with the prompt. |
| working | The host observed the agent working. |
| waiting | Running, with a finished turn or no activity. |
| queued | Not started. |
| reported | The agent sent its report. This is the agent's claim. |
| stopped | The agent's process stopped. |
| fault | The runtime is unavailable or its recording failed. |

The count of work
waiting on a person adds open team decisions outside missions and open mission
decisions, so a run can wait on its owner while no agent holds a prompt. A
blocked team outside a mission and a goal adds one, unless an open decision or a
held prompt already counts the same owner action. A paused team adds its open
decision only when the host's `held` field says that the answer is taken. The
clients write "waiting on you" on the owner's device and "waiting on the owner"
on every other device.

No state records completion, approval, or a merge. "Merge reported" is the
delivery agent's report.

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

## Code context

The code context is each directory that an agent touched. It never includes
symbols or source text.

An agent's links to code come from three sources. They are never merged.

| Link | Source |
| --- | --- |
| planned | The paths the team plan gave the agent's task. |
| read, edit | File paths in the agent's recorded tool inputs. |
| integrated | The paths the host read from Git for the task's integrated change. |

Observed tool inputs show what an agent's tools were pointed at. They do not
show that the agent understood or used the content, and an observed edit is
not a landed change.

An agent has `no signal` until the host has read a tool input that a provider
hook recorded for its session. That is the case when the
provider's hooks are off (Codex hooks are off by default), when the session
was started with native arguments or in the native UI, before the agent's
first tool call, while the host is still reading a long journal, and when the
session has no host journal or its journal cannot be read. Agents of providers
other than Claude Code and Codex always have no signal. The state describes
what the host has seen, not what the agent did, and such an agent keeps its
planned and integrated links.

The code map comes from the repository graph checkpoints described in
[repository graphs](repository-graphs.md). The phone's Swarm view and the Areas
tab of the workbench's Swarm view read each project's shared graph lane and the
context endpoints below. `infinite swarm` and the Mac app read no code context.

## Host endpoints

All four are `GET`, open to every paired role, and admitted over the relay.

| Endpoint | Returns |
| --- | --- |
| `/api/teams?view=list` | Bounded team list projection (capped at 16 ordered wait reasons / 240-char summaries and member liveness fields). |
| `/api/projects/:id/graph/map?lane=` | The directory-level code map for a project lane. |
| `/api/teams/:id/context` | Touched files per member of a team run. |
| `/api/sessions/:id/context` | Touched files for one session. |

`/api/me` reports `capabilities.swarmContext` on a host that serves the three
code-map and context endpoints (`/api/projects/:id/graph/map?lane=`,
`/api/teams/:id/context`, `/api/sessions/:id/context`). It does not cover
`/api/teams?view=list`, which is always available. `/api/me` also reports
`providerCapabilities.<provider>.observesToolInputs` so clients derive
tool-input observability from host metadata rather than hardcoded provider IDs.
An older host serves no code map and no observed touches.

The touch index is in memory, incremental, and bounded: eight journal reads
per session per request, four sessions read at a time across the host, 300
files per session, 256 sessions. When the index is full of sessions that are
still being read, a further session is answered with `complete: false` and no
files, and is admitted on a later request. Shell commands are read
conservatively: only words written literally in the command count, and a
command the recorder cut short counts for nothing. The index is rebuilt on
demand after a restart.

## Decision Queue

`GET /api/decision-queue` lists what waits on a person: session prompts, team
decisions, and mission decisions, oldest first. Answers go through the existing
session, team, and mission routes, so the same roles, control lease, and
revision checks apply. A viewer reads the queue and cannot answer. Only the
owner answers a mission decision. The remote relay gains no new route.

The phone app shows the queue at `/decisions`
(`apps/mobile/src/features/queue/DecisionQueueScreen.tsx`), entered from a
"Decisions" row with a live count on the Board (hidden when the host returns
`404` for `/api/decision-queue`). It takes answers only while its copy of the
queue is the host's current answer. It sends team and mission answers once with
their `requestId` and `revision`, and reuses both on retry. On this page only
the owner answers a session permission or a destructive request. For a session
prompt that requires input control, a tap on an answer takes free control for
that one answer, checks the current request, sends the answer and releases
control. When another device holds control, the phone offers an explicit
"Take over" button and never takes over silently. A session card shows at most
three lines of the request, and "Show all" expands the full text in place. An
approval other than a plain one-time "Yes", and any answer to a destructive
request other than a rejection, asks for confirmation first. A decision
answered there leaves the queue at once. If the fifth read after the answer
still lists it, it shows again.
