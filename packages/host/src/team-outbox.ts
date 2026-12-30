import { captureStart } from "./eval-rules.js";
import type { OutboxEvent } from "./evidence/outbox.js";
import { eventProblem } from "./evidence/store.js";
import { mapConcurrent } from "./keyed-queue.js";
import { MAX_OUTBOX_EVENTS, runEventKey, runSummaryCounts, type MemberStopDetail, type MemberStopReason, type ReplacementCause } from "./run-events.js";
import { reconciledOutcomeEvents } from "./search-events.js";
import { clearStopRefusedReason, type StopRefusalBackoff } from "./stall-recovery.js";
import { isBenignOutboxError, type TeamDiagnostics } from "./team-diagnostics.js";
import {
  ENTRY_DROP_TEXT,
  ENTRY_INGEST_MEMBERS,
  ENTRY_UNRESOLVED_SUPERSEDE_TEXT,
  EntryIngestQueue,
  ingestRunMemberEntries,
} from "./team-entry-ingest.js";
import { timestamp, type TeamKernel } from "./team-kernel.js";
import { notedLeftover } from "./team-leftover.js";
import type { TeamRegister } from "./team-register.js";
import type { TeamMember, TeamRun, TeamTask } from "./team-types.js";
import type { CommandResult } from "./team-workspace.js";
import type { TeamSearchRuntime } from "./team-search-runtime.js";
import { commandLeftoverEvent, type Stored, type TeamServiceOptions } from "./teams.js";

const ENTRY_DRAIN_RUNS = 4;

export type OutboxHost = Pick<TeamKernel, "records" | "manager" | "closed" | "save" | "event" | "enqueue"> & {
  readonly options: TeamServiceOptions | undefined;
  readonly entryBacklog: Set<string>;
  readonly entryQueue: EntryIngestQueue;
  readonly deletingRuns: ReadonlySet<string>;
  readonly diag: Pick<TeamDiagnostics, "warnDroppedEventKind" | "warnUnexpected" | "warnUnbuiltEventKind">;
  readonly objectiveTests: Pick<TeamRegister, "propose">;
  readonly stopBackoff: Pick<StopRefusalBackoff, "clear">;
  readonly searchRuntime: Pick<TeamSearchRuntime, "onMemberLeft">;
  sealedRun(id: string): TeamRun | undefined;
};

export class TeamOutbox {
  private readonly delivered = new WeakMap<TeamRun, Set<string>>();
  constructor(private readonly host: OutboxHost) {}
  mirrorEntries(run: TeamRun) {
    const entries = this.host.options?.entries;
    if (!entries) return;
    if (entries.mirror(run)) this.host.entryBacklog.delete(run.id);
    else this.host.entryBacklog.add(run.id);
  }
  drainEntries() {
    const entries = this.host.options?.entries;
    if (!entries || this.host.entryBacklog.size === 0) return;
    for (const id of [...this.host.entryBacklog].slice(0, ENTRY_DRAIN_RUNS)) {
      if (!entries.retryable()) return;
      this.host.entryBacklog.delete(id);
      if (!this.host.records.has(id)) continue;
      if (entries.held(id) || entries.unread(id)) { this.host.entryBacklog.add(id); continue; }
      const run = this.host.sealedRun(id);
      if (run === undefined) { entries.noteUnread(id); this.host.entryBacklog.add(id); continue; }
      if (entries.retry(run) !== "done") this.host.entryBacklog.add(id);
    }
  }
  private ingestGroups(): [string, string[]][] {
    const groups = new Map<string, string[]>();
    for (const { runId, memberId } of this.host.entryQueue.take(ENTRY_INGEST_MEMBERS)) groups.set(runId, [...(groups.get(runId) ?? []), memberId]);
    return [...groups.entries()];
  }
  private ingestRun(runId: string, memberIds: readonly string[]) {
    const entries = this.host.options?.entries;
    if (!entries || this.host.closed || this.host.deletingRuns.has(runId)) return;
    const stored = this.host.records.get(runId);
    const result = ingestRunMemberEntries(this.host.entryQueue, stored?.run, memberIds, { events: (id, after, limit, types) => this.host.manager.events(id, after, limit, types), entries, kept: (run, member, posts) => this.host.objectiveTests.propose(run.id, member, posts) });
    if (!result || !stored) return;
    const newDrop = result.dropped > 0 && !stored.run.events.some(event => event.text === ENTRY_DROP_TEXT);
    if (newDrop) this.host.event(stored, ENTRY_DROP_TEXT);
    const alreadyWarnedUnresolved = stored.unresolvedSupersedeWarned === true
      || stored.run.events.some(event => event.text === ENTRY_UNRESOLVED_SUPERSEDE_TEXT);
    const hasUnresolved = result.unresolvedSupersedes > 0 || entries.hasUnresolvedSupersedes?.(runId) === true;
    const newUnresolved = !alreadyWarnedUnresolved && hasUnresolved;
    if (newUnresolved) {
      this.host.event(stored, ENTRY_UNRESOLVED_SUPERSEDE_TEXT);
      stored.unresolvedSupersedeWarned = true;
    }
    if (newDrop || newUnresolved || result.advanced) this.host.save(stored);
  }
  ingestEntries() { if (this.host.options?.entries && this.host.entryQueue.size > 0) for (const [runId, memberIds] of this.ingestGroups()) this.ingestRun(runId, memberIds); }
  async ingestEntriesAsync() { if (this.host.options?.entries && this.host.entryQueue.size > 0) await mapConcurrent(this.ingestGroups(), 16, ([runId, memberIds]) => this.host.enqueue(runId, () => { this.ingestRun(runId, memberIds); })); }
  emitStatusEvents(stored: Stored, statusAt: string) {
    const run = stored.run;
    if (stored.ledgerStatus !== run.status) {
      stored.ledgerStatus = run.status;
      if (run.status === "blocked") {
        this.emit(stored, "run.blocked", [run.revision, statusAt], {}, { code: run.blockCode, sourceMemberId: stored.ledgerBlockSource });
      } else if (["ready-for-review", "merged", "no-change", "cancelled"].includes(run.status)) {
        this.emit(stored, "run.settled", [run.revision, run.status, statusAt], {}, { status: run.status, summary: runSummaryCounts(run) });
      }
    }
    stored.ledgerBlockSource = undefined;
  }
  emit(stored: Stored, kind: string, keyParts: readonly (string | number)[],
    ids: { memberId?: string; taskId?: string; revision?: number }, data: Record<string, unknown>): void {
    try {
      if (!this.host.options?.events) return;
      const run = stored.run, key = runEventKey(kind, run.id, keyParts);
      const outbox = (stored.outbox ??= []);
      if (outbox.some(waiting => waiting.key === key)) return;
      const event: OutboxEvent = {
        key, runId: run.id, revision: ids.revision ?? run.revision, at: timestamp(), kind,
        ...(ids.memberId === undefined ? {} : { memberId: ids.memberId }),
        ...(ids.taskId === undefined ? {} : { taskId: ids.taskId }),
        data: { v: 1, ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) },
      };
      const problem = eventProblem(event);
      if (problem !== undefined) { this.host.diag.warnDroppedEventKind(kind, problem); return; }
      if (outbox.length >= MAX_OUTBOX_EVENTS) {
        outbox.shift();
        stored.ledgerGap = { dropped: (stored.ledgerGap?.dropped ?? 0) + 1, firstAt: stored.ledgerGap?.firstAt ?? timestamp() };
      }
      outbox.push(event);
    } catch (error) { this.host.diag.warnUnexpected("emit", error); }
  }
  emitWith(stored: Stored, kind: string, keyParts: readonly (string | number)[],
    ids: { memberId?: string; taskId?: string; revision?: number }, build: () => Record<string, unknown>): void {
    if (!this.host.options?.events) return;
    let data: Record<string, unknown>;
    try { data = build(); }
    catch { this.host.diag.warnUnbuiltEventKind(kind); return; }
    this.emit(stored, kind, keyParts, ids, data);
  }
  captureIntegrated(stored: Stored, member: TeamMember, task: TeamTask, commit: string, head: string): void {
    try {
      if (!this.host.options?.capture?.enabled(stored.run.projectId)) return;
      this.host.options?.capture?.integrated(captureStart(stored.run, task, member, { commit, head, at: timestamp() }));
    } catch (error) { this.host.diag.warnUnexpected("capture-integrated", error); }
  }
  captureApproved(stored: Stored, reviewedHead: string): void {
    try {
      if (!this.host.options?.capture?.enabled(stored.run.projectId)) return;
      this.host.options?.capture?.approved({ runId: stored.run.id, workspace: stored.run.workspace, anchorCommit: stored.run.baseCommit, reviewedHead, at: timestamp() });
    } catch (error) { this.host.diag.warnUnexpected("capture-approved", error); }
  }
  linkReplacement(stored: Stored, next: TeamMember, previous: TeamMember, cause: ReplacementCause): void {
    if (previous.goalCriteriaPlan) next.goalCriteriaPlan = previous.goalCriteriaPlan;
    if (!this.host.options?.events) return;
    (stored.ledgerReplaces ??= {})[next.memberId] = { memberId: previous.memberId, cause };
  }
  memberStopped(stored: Stored, member: TeamMember, reason: MemberStopReason, detail?: MemberStopDetail): boolean { this.host.stopBackoff.clear(member.memberId); clearStopRefusedReason(stored.run, member);
    const handled = member.role === "implementer"
      ? this.host.searchRuntime.onMemberLeft(stored, member, reason === "stall" ? "stall" : reason === "limit" ? "limit" : reason === "no-report" ? "no-report" : "conflict")
      : false;
    if (member.role === "permission-coordinator") return handled;
    this.emitWith(stored, "member.stopped", [member.memberId],
      { memberId: member.memberId, taskId: member.taskId, revision: member.revision },
      () => ({ role: member.role, reason, ...(detail ? { detail } : {}), reported: Boolean(member.report) }));
    return handled;
  }
  flushOutbox(stored: Stored, afterGap = false): boolean {
    const events = this.host.options?.events;
    if (!events) return true;
    try {
      const { run } = stored;
      const delivered = this.delivered.get(run);
      const pending = reconciledOutcomeEvents(run, stored.outbox ?? [], delivered);
      if (pending.length) {
        if (pending.some(event => (event.kind === "search.started" || event.kind === "relay.applied") && eventProblem(event))) return false;
        const result = events.flush(pending);
        if (!result.stored) return false;
        if (result.refused > 0) stored.ledgerGap = { dropped: (stored.ledgerGap?.dropped ?? 0) + result.refused, firstAt: stored.ledgerGap?.firstAt ?? timestamp() };
        else {
          for (const event of pending) {
            if (!event.kind.startsWith("search.") && event.kind !== "relay.applied" && event.kind !== "ledger.gap") continue;
            const sent = this.delivered.get(run) ?? new Set<string>();
            sent.add(event.key);
            this.delivered.set(run, sent);
          }
        }
      }
      if (stored.outbox?.length) stored.outbox = [];
      const gap = stored.ledgerGap;
      if (!gap || afterGap) return !stored.outbox?.length;
      stored.ledgerGap = undefined;
      this.emit(stored, "ledger.gap", [gap.firstAt], {}, { dropped: gap.dropped });
      return this.flushOutbox(stored, true);
    } catch (error) { if (!isBenignOutboxError(error, this.host.closed)) this.host.diag.warnUnexpected("flush-outbox", error); return false; }
  }
  async noteLeftover(stored: Stored, result: CommandResult) {
    if (!result.leftover) return;
    await this.host.enqueue(stored.run.id, () => {
      if (this.host.closed) return;
      stored.leftover = notedLeftover(stored.leftover, stored.pending?.witness, stored.pending?.id, timestamp());
      this.host.event(stored, commandLeftoverEvent);
      this.host.save(stored);
    });
  }
}
