import type { OutboxEvent } from "./evidence/outbox.js";
import { runEventKey } from "./run-events.js";
import type { SearchEvent, SearchState } from "./search-engine.js";
import type { TeamRun } from "./team-types.js";

type Assignment = { taskId: string; revision: number };
type Receipt = Extract<SearchEvent, { kind: "started" }>;
type EventKind = "search.admitted" | "search.started" | "search.widened" | "search.captured"
  | "search.gated" | "search.resolved" | "search.abandoned" | "search.measured";

export type SearchEvidenceEvent = {
  kind: EventKind;
  keyParts: string[];
  ids: Assignment & { memberId: string };
  data: Record<string, unknown>;
};

export function searchAssignment(run: TeamRun, search: SearchState & { revision?: number }): Assignment | undefined {
  const taskId = search.decisionKey;
  if (search.revision !== undefined) return { taskId, revision: search.revision };
  const matches = run.members.filter(member => member.memberId === search.contestants[0]?.memberId);
  const first = matches[0];
  if (matches.length !== 1 || !first || first.runId !== run.id || first.taskId !== taskId || first.role !== "implementer") return;
  return { taskId, revision: first.revision };
}

export function searchEvents(search: SearchState, assignment: Assignment, receipt?: Receipt): SearchEvidenceEvent[] {
  const events: SearchEvidenceEvent[] = [];
  const primary = search.contestants[0]!;
  const { id: searchId, mode, armedAt, base } = search;
  const add = (kind: EventKind, fields: Record<string, unknown>, memberId = primary.memberId) => {
    events.push({
      kind, keyParts: [JSON.stringify([searchId, memberId])], ids: { ...assignment, memberId },
      data: { searchId, mode, ...fields },
    });
  };
  add("search.admitted", { start: search.start, criterionId: search.criterionId, profileId: primary.profileId });
  if (mode === "live" && armedAt) {
    add("search.started", { armedAt, ...(base && { base }) });
    const challengers = search.contestants.slice(1);
    for (const [index, member] of challengers.entries()) {
      add("search.widened", { armedAt, profileId: member.profileId, attemptIndex: index + 2 }, member.memberId);
    }
    if (search.widened && receipt && receipt.launch === search.launches) {
      for (const member of receipt.challengers) {
        if (search.contestants.some(item => item.memberId === member.memberId)) continue;
        add("search.widened", { armedAt, profileId: member.profileId, late: true, launch: receipt.launch }, member.memberId);
      }
    }
    const captured = search.contestants.filter(c => c.captured !== undefined).sort((a, b) => a.captured! - b.captured!);
    for (const member of captured) {
      add("search.captured", { armedAt, captured: member.captured, commit: member.commit ?? null, tree: member.tree ?? null }, member.memberId);
      if (member.gate) add("search.gated", { armedAt, gate: member.gate }, member.memberId);
    }
  }
  if (search.state === "measured" || search.state === "resolved" || search.state === "exhausted" || search.state === "abandoned") {
    const kind = search.state === "measured" ? "search.measured" : search.state === "abandoned" ? "search.abandoned" : "search.resolved";
    add(kind, {
      state: search.state, ...(armedAt && { armedAt }), ...(base && { base }),
      reason: search.endReason ?? null, class: search.class ?? null,
      contestants: search.contestants.map(member => ({
        memberId: member.memberId, selected: member.memberId === search.winner, captured: member.captured !== undefined,
        gate: member.gate ?? null, left: member.left ?? null,
      })),
    });
  }
  return events;
}

export function reconciledOutcomeEvents(run: TeamRun & { relayApplied?: true }, waiting: OutboxEvent[], delivered?: ReadonlySet<string>): OutboxEvent[] {
  if (!run.relayApplied && !run.searches?.length) return waiting;
  const markers = new Map<string, OutboxEvent>();
  const at = run.updatedAt;
  if (run.relayApplied) {
    const key = runEventKey("relay.applied", run.id);
    markers.set(key, { key, runId: run.id, kind: "relay.applied", revision: 1, at: run.createdAt, data: { v: 1 } });
  }
  for (const search of run.searches ?? []) {
    const assignment = searchAssignment(run, search);
    if (!assignment) {
      if (search.mode === "live" && search.armedAt) {
        const key = runEventKey("ledger.gap", run.id, ["search", search.id]);
        markers.set(key, { key, runId: run.id, kind: "ledger.gap", revision: run.revision, at, data: { v: 1, dropped: 1 } });
      }
      continue;
    }
    for (const { kind, keyParts, ids, data } of searchEvents(search, assignment)) {
      const key = runEventKey(kind, run.id, keyParts);
      markers.set(key, { key, runId: run.id, kind, ...ids, at, data: { v: 1, ...data, reconciled: true } });
    }
  }
  for (const event of waiting) if (markers.has(event.key)) markers.set(event.key, event);
  const ordered = [...markers.values()].filter(event => !delivered?.has(event.key));
  const rest = waiting.filter(event => !markers.has(event.key));
  const before = rest.findIndex(event => event.kind !== "run.created");
  if (before === -1) return [...rest, ...ordered];
  return [...rest.slice(0, before), ...ordered, ...rest.slice(before)];
}
