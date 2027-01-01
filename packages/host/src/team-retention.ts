import { DEFAULT_TEAM_RETENTION, workspaceRetentionMinutes, type TeamMember, type TeamPublicationCategory, type TeamRun, type TeamView } from "./team-types.js";
import { rm as rmAsync } from "node:fs/promises";
import { z } from "zod";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { EvidenceStore } from "./evidence/store.js";
import { runEventKey, runSummaryCounts } from "./run-events.js";
import { hostGithubGrantEnvironment } from "./github-grants.js";
import { ensureDefaultTeamRoot, ensureHostDirectory, publishTeamHead, removeMemberWorkspace, removeTeamWorkspace, snapshotMemberWork, TeamError } from "./team-workspace.js";
import { isSharedReadWorkspace } from "./scout-workspace.js";
import { activeMember, assignment, digest, filesystemEntryExists, type TeamKernel, teamRunDirectory } from "./team-kernel.js";
import type { EntryIngestQueue } from "./team-entry-ingest.js";
import { intakeEndedByRemoval } from "./review-feedback.js";
import type { RetentionState, Stored, TeamServiceOptions } from "./teams.js";
import { MemberTraces, removeMemberTraces, type TraceSettlementHost } from "./member-traces.js";
import { CENSUS_TTL_MS } from "./team-leftover.js";
import { processesCleared, type CommandFence, type TakenCensus } from "./team-command-fence.js";
import { spriteFinished, type SpriteMemberWork } from "./sprites/member-work.js";
import type { SpriteMemberPlacement } from "./sprites/member-types.js";
import { isOpen } from "./search-engine.js";
import { TrackedTaskSet } from "./team-diagnostics.js";

function retentionEventAt(run: TeamRun) {
  const event = [...run.events].reverse().find(item => {
    switch (run.status) {
      case "merged": return item.text.includes("reported a merged pull request");
      case "no-change": return item.text.includes("reported no justified change");
      case "cancelled": return item.text.startsWith("Team cancelled.");
      case "ready-for-review": return ["Ready for human review", "reported an open pull request", "reported a pull request for the reviewed commit"].some(text => item.text.includes(text));
      case "blocked": return item.text === run.reason || item.text.includes("recovery stopped after repeated unchanged remote evidence");
      default: return false;
    }
  });
  return event?.at ?? run.updatedAt ?? run.createdAt;
}

export function teamRetentionState(stored: Stored, now: () => string): RetentionState {
  if (!stored.retention) stored.retention = { status: stored.run.status, statusAt: retentionEventAt(stored.run), integratedAt: {}, removalErrors: {} };
  else if (stored.retention.status !== stored.run.status) {
    stored.retention.status = stored.run.status;
    stored.retention.statusAt = now();
  }
  stored.retention.integratedAt ??= {};
  stored.retention.removalErrors ??= {};
  return stored.retention;
}

export type RetentionHost = Pick<TeamKernel, "records" | "commands" | "manager" | "config" | "closed" | "save" | "block" | "event" | "record" | "enqueue" | "assertRunPath"> & {
  visible(id: string): Stored;
  readonly options: TeamServiceOptions | undefined;
  readonly memberWork: Pick<SpriteMemberWork, "collect" | "pause" | "retire">;
  readonly directory: string;
  readonly recorders: Map<string, unknown>;
  readonly entryBacklog: Set<string>;
  readonly entryQueue: EntryIngestQueue;
  readonly evidence: EvidenceStore | undefined;
  view(stored: Stored): TeamView;
  emit(stored: Stored, kind: string, keyParts: readonly (string | number)[], ids: { memberId?: string; taskId?: string; revision?: number }, data: Record<string, unknown>): void;
  flushOutbox(stored: Stored, afterGap?: boolean): boolean;
  persistRetiredRunId(id: string): void;
  retentionNow(): string;
  retentionState(stored: Stored): RetentionState;
  publicationTarget(stored: Stored): { repository: string; remoteUrl: string } | undefined;
  needsPublication(stored: Stored): boolean;
  startPublication(stored: Stored): boolean;
  refreshOperationCensus(stored: Stored, force?: boolean, withLeftover?: boolean): Promise<NonNullable<Stored["census"]>["state"] | undefined>;
  readonly fence: CommandFence;
  closeStaleBlockedRun(stored: Stored, hours: number): Promise<void>;
  onBackgroundTask?: () => void;
};

const REMOVAL_RETRY_MS = 5 * 60_000;
const SPRITE_REFUSAL_LIMIT = 3;
const rejectedSpriteWork = new Set(["nested-repository", "sprite-collect-limit", "sprite-collect-invalid", "sprite-scratch-incomplete",
  "sprite-workspace-changed", "sprite-workspace-reused", "workspace-operation-failed"]);
const retireSpriteSchema = z.strictObject({
  revision: z.int().positive(), sessionId: z.uuid(), discardUncollectedWork: z.literal(true),
});
class TraceRemovalError extends TeamError {}
const EVIDENCE_WAIT_MS = 24 * 3600_000;
function pathStrictlyInside(root: string, target: string) {
  const rel = relative(resolve(root), resolve(target));
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function hostSave(member: TeamMember) {
  return member.savedWork?.state === "lost" ? member.sprite?.hostSave : member.savedWork;
}

function setHostSave(member: TeamMember, save: SpriteMemberPlacement["hostSave"]) {
  if (member.savedWork?.state !== "lost") member.savedWork = save;
  else {
    if (!member.sprite) throw new Error("The lost member has no Sprite placement.");
    member.sprite.hostSave = save;
  }
}

export class TeamRetention {
  readonly removingRuns = new Set<string>();
  readonly deletingRuns = new Set<string>();
  readonly removalTasks: Set<Promise<void>>;
  readonly retiringSprites = new Map<string, Promise<void>>();
  private readonly spriteRetries = new Map<string, { after: number; refusals: number }>();
  private readonly memberWorkSaveRuns = new Set<string>();
  readonly memberWorkSaveTasks: Set<Promise<void>>;
  readonly memberWorkSaveControllers = new Map<string, AbortController>();
  private readonly removalWaiters: Array<() => void> = [];
  private activeRemovals = 0;
  private memberTraces?: MemberTraces;
  private get traces() { return this.memberTraces ??= new MemberTraces(this.host.config.stateDir); }
  findMemberTraces() { void this.traces; }
  constructor(private readonly host: RetentionHost) {
    this.removalTasks = new TrackedTaskSet<Promise<void>>(() => this.host.onBackgroundTask?.());
    this.memberWorkSaveTasks = new TrackedTaskSet<Promise<void>>(() => this.host.onBackgroundTask?.());
  }
  private traceHost(): TraceSettlementHost {
    const { manager } = this.host;
    return {
      stateDir: this.host.config.stateDir,
      now: () => this.host.options?.now?.() ?? Date.now(),
      exited: async sessionId => {
        const status = (await manager.state(sessionId)).status;
        if (status === "exited") return true;
        if (status !== "unavailable") return false;
        try { manager.meta(sessionId); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
      },
    };
  }
  private teamRoot(stored: Stored) {
    const root = stored.root ?? this.host.config.teams?.workspaceDir;
    if (!root) throw new TeamError(409, "invalid-workspace", "The team workspace is outside its configured root.");
    return stored.anchor ? ensureHostDirectory(stored.anchor, root, 0o750, false) : ensureDefaultTeamRoot(root, false);
  }
  private ownerPreventsRemoval(run: TeamRun) {
    return Boolean(run.goal || run.missionId || run.handoff) && (this.host.options?.ownerActive?.(run) ?? true);
  }
  private hasPendingPreparationFrom(stored: Stored) {
    const runDirectory = teamRunDirectory(stored.run.workspace);
    for (const candidate of this.host.records.values()) {
      if (candidate.run.id === stored.run.id || candidate.pending?.kind !== "prepare" || !candidate.source?.path) continue;
      if (pathStrictlyInside(runDirectory, candidate.source.path)) return true;
    }
    return false;
  }
  private assertRunRetentionSafe(stored: Stored) {
    if (this.ownerPreventsRemoval(stored.run))
      throw new TeamError(409, "team-retained", "A live goal, mission or handoff still uses this run as its source; it is removed when that owner finishes.");
    if (this.hasPendingPreparationFrom(stored))
      throw new TeamError(409, "team-in-use", "Another run is preparing from this run's workspace; retry removal after preparation settles.");
  }
  private memberWorkDone(run: TeamRun, member: TeamMember) {
    const saved = hostSave(member);
    return saved?.revision === run.revision && ["published", "nothing-to-save", "gave-up"].includes(saved.state);
  }
  private memberWorkGroups(stored: Stored) {
    const { run } = stored;
    if (!["cancelled", "blocked"].includes(run.status) || run.workspaceRemovedAt || !this.host.publicationTarget(stored)) return [];
    const groups = new Map<string, TeamMember[]>();
    for (const member of run.members) {
      if (member.role === "scout" || isSharedReadWorkspace(run.workspace, member.cwd)) continue;
      if (member.cwd === run.workspace || member.workspaceRemovedAt || !filesystemEntryExists(member.cwd) || this.memberWorkDone(run, member)) continue;
      const members = groups.get(member.cwd) ?? [];
      members.push(member);
      groups.set(member.cwd, members);
    }
    return [...groups].map(([cwd, members]) => ({ cwd, members }));
  }
  private needsMemberWorkSaved(stored: Stored) {
    return this.memberWorkGroups(stored).length > 0;
  }
  private memberWorkRetryDue(stored: Stored, now: number) {
    return this.memberWorkGroups(stored).some(group => group.members.some(member => {
      const saved = hostSave(member);
      return saved?.state === "retrying" && (saved.revision !== stored.run.revision || Boolean(saved.failure && now >= Date.parse(saved.failure.retryAt)));
    }));
  }
  private recordMemberWork(stored: Stored, member: TeamMember, savedWork: NonNullable<SpriteMemberPlacement["hostSave"]>, eventText?: string, additionalEventText?: string) {
    return this.host.enqueue(stored.run.id, () => {
      if (this.host.records.get(stored.run.id) !== stored) return;
      const previous = hostSave(member), previousEvents = stored.run.events.slice();
      setHostSave(member, savedWork);
      if (eventText && !stored.run.events.some(event => event.text === eventText)) this.host.event(stored, eventText);
      if (additionalEventText && !stored.run.events.some(event => event.text === additionalEventText)) this.host.event(stored, additionalEventText);
      try { this.host.save(stored); }
      catch (error) {
        setHostSave(member, previous);
        stored.run.events = previousEvents;
        throw error;
      }
    });
  }
  startMemberWorkSave(stored: Stored) {
    const { run } = stored, target = this.host.publicationTarget(stored);
    if (this.host.closed || !target || !this.needsMemberWorkSaved(stored) || this.memberWorkSaveRuns.has(run.id)) return false;
    const now = this.host.options?.now?.() ?? Date.now();
    const groups = this.memberWorkGroups(stored).map(group => ({ ...group, members: group.members.filter(member => {
      const saved = hostSave(member);
      return !saved?.failure || saved.revision !== run.revision || now >= Date.parse(saved.failure.retryAt);
    }) })).filter(group => group.members.length > 0);
    if (!groups.length) return false;
    const id = run.id, revision = run.revision, runBranch = run.branch, controller = new AbortController();
    this.memberWorkSaveRuns.add(id);
    this.memberWorkSaveControllers.set(id, controller);
    const grantEnv = (member: TeamMember, ref: string) => hostGithubGrantEnvironment(this.host.config, {
      sid: `save-member-work:${id}:${member.memberId}`, project: run.projectId, repo: target.repository, ops: ["push"], refs: [ref],
    });
    let task: Promise<void>;
    task = (async () => {
      for (const group of groups) {
        const representative = group.members.find(member => this.memberIntegratedAt(stored, member) === undefined) ?? group.members[0]!;
        let snapshot: Awaited<ReturnType<typeof snapshotMemberWork>> | undefined;
        let snapshotFailed = false;
        try {
          const latest = [...run.members].reverse().find(member => member.cwd === group.cwd)!;
          let collectedTree: string | undefined;
          if (latest.savedWork?.state !== "lost") {
            await this.host.memberWork.collect(stored, latest, controller.signal);
            collectedTree = latest.sprite?.collected?.tree;
          }
          snapshot = await snapshotMemberWork(group.cwd, representative.baseCommit,
            { skipIfResultTree: this.memberIntegratedAt(stored, representative) !== undefined, collectedTree }, this.host.config.teams?.commandPrefix, controller.signal,
            this.host.options?.memberWorkCommandTimeoutMs ?? 30000, this.host.options?.memberWorkCommandStopGraceMs ?? 2000);
        } catch {
          snapshotFailed = true;
        }
        if (controller.signal.aborted) return;
        for (const member of group.members) {
          if (this.memberWorkDone(run, member)) continue;
          const currentNow = this.host.options?.now?.() ?? Date.now();
          const saved = hostSave(member);
          if (saved?.failure && saved.revision === revision && currentNow < Date.parse(saved.failure.retryAt)) continue;
          if (snapshotFailed) {
            await this.recordMemberWorkFailure(stored, member, revision, target.repository, `${runBranch}-wip-${member.memberId}`, undefined, "other");
            continue;
          }
          if (!snapshot) {
            await this.recordMemberWork(stored, member, { revision, state: "nothing-to-save", at: this.host.retentionNow() });
            continue;
          }
          const primaryBranch = `${runBranch}-wip-${member.memberId}`;
          if (!snapshot.commit) {
            if (snapshot.nestedRepository) {
              const nestedEvent = `Member ${member.memberId} has changes inside a nested repository or submodule that the host cannot save to GitHub. The workspace will be removed after the remaining attempts unless the owner saves the work.`;
              await this.recordMemberWorkFailure(stored, member, revision, target.repository, primaryBranch, undefined, "nested-repository", nestedEvent);
            } else await this.recordMemberWork(stored, member, { revision, state: "nothing-to-save", at: this.host.retentionNow() });
            continue;
          }
          let branch = primaryBranch;
          let outcome: Awaited<ReturnType<typeof publishTeamHead>>;
          try {
            outcome = await publishTeamHead(group.cwd, target.remoteUrl, snapshot.commit, branch, this.host.config.teams?.commandPrefix, controller.signal,
              ref => grantEnv(member, ref), this.host.options?.memberWorkPushTimeoutMs ?? 120000, this.host.options?.memberWorkCommandStopGraceMs ?? 2000);
            if (!outcome.published && outcome.category === "rejected") {
              branch = `${primaryBranch}-${snapshot.commit.slice(0, 8)}`;
              outcome = await publishTeamHead(group.cwd, target.remoteUrl, snapshot.commit, branch, this.host.config.teams?.commandPrefix, controller.signal,
                ref => grantEnv(member, ref), this.host.options?.memberWorkPushTimeoutMs ?? 120000, this.host.options?.memberWorkCommandStopGraceMs ?? 2000);
            }
          } catch {
            outcome = { published: false, category: "other" };
          }
          if (controller.signal.aborted) return;
          if (snapshot.nestedRepository) {
            const nestedEvent = `Member ${member.memberId} has changes inside a nested repository or submodule that the host cannot save to GitHub. The workspace will be removed after the remaining attempts unless the owner saves the work.`;
            await this.recordMemberWorkFailure(stored, member, revision, target.repository, branch, snapshot.commit, "nested-repository", nestedEvent);
            continue;
          }
          if (outcome.published) {
            const eventText = `Saved unfinished work of member ${member.memberId} as ${snapshot.commit.slice(0, 12)} to GitHub ${target.repository} ${branch} before its workspace is removed.`;
            await this.recordMemberWork(stored, member, { revision, state: "published", repository: target.repository, branch, commit: snapshot.commit, at: this.host.retentionNow() }, eventText);
          } else await this.recordMemberWorkFailure(stored, member, revision, target.repository, branch, snapshot.commit, outcome.category);
        }
      }
    })().catch(() => {
      console.warn("Could not record the result of a background team member work save.");
    }).finally(() => {
      this.memberWorkSaveRuns.delete(id);
      this.memberWorkSaveControllers.delete(id);
      this.memberWorkSaveTasks.delete(task);
    });
    this.memberWorkSaveTasks.add(task);
    return true;
  }
  private recordMemberWorkFailure(stored: Stored, member: TeamMember, revision: number, repository: string, branch: string, commit: string | undefined, category: TeamPublicationCategory, additionalEventText?: string) {
    const previous = hostSave(member);
    const attempts = previous?.revision === revision && previous.failure ? previous.failure.attempts + 1 : 1;
    const state = attempts >= 5 ? "gave-up" : "retrying";
    const at = this.host.retentionNow();
    const retryAt = new Date(Date.parse(at) + 60_000 * 2 ** (attempts - 1)).toISOString();
    const failure = { category, attempts, at, retryAt };
    const eventText = state === "gave-up"
      ? `Could not save unfinished work of member ${member.memberId} to GitHub after 5 attempts (${category}); its workspace is removed with the run.`
      : `Could not save unfinished work of member ${member.memberId} to GitHub (${category}); the host retries before removing the workspace.`;
    return this.recordMemberWork(stored, member, { revision, state, repository, branch, ...(commit ? { commit } : {}), at, failure }, eventText, additionalEventText);
  }
  private async withRemovalSlot<T>(operation: () => Promise<T>) {
    if (this.activeRemovals >= 2) await new Promise<void>(resolve => this.removalWaiters.push(resolve));
    else this.activeRemovals++;
    try { return await operation(); }
    finally {
      const next = this.removalWaiters.shift();
      if (next) next();
      else this.activeRemovals--;
    }
  }
  private removeOutsideQueue(stored: Stored, remove: () => Promise<unknown>, completed: (result: unknown) => void | Promise<void>, failed: (error: unknown) => void | Promise<void>) {
    const id = stored.run.id;
    if (this.removingRuns.has(id)) return false;
    this.removingRuns.add(id);
    let task: Promise<void>;
    task = (async () => {
      let didFail = false, failure: unknown, result: unknown;
      try { result = await this.withRemovalSlot(remove); }
      catch (error) { didFail = true; failure = error; }
      try { await this.host.enqueue(id, () => didFail ? failed(failure) : completed(result)); }
      catch (error) { console.warn("Could not record the result of a background team workspace removal.", error); }
      finally { this.removingRuns.delete(id); }
    })().finally(() => this.removalTasks.delete(task));
    this.removalTasks.add(task);
    return true;
  }
  retireSprite(id: string, memberId: string, input: unknown) {
    const body = retireSpriteSchema.parse(input);
    return this.host.enqueue(id, async () => {
      const stored = this.host.visible(id);
      const member = stored.run.members.find(item => item.memberId === memberId);
      if (!member?.sprite?.name || member.sessionId !== body.sessionId || stored.run.revision !== body.revision)
        throw new TeamError(409, "sprite-retirement-mismatch", "Refresh the team and confirm the member session and run revision before discarding work.");
      if (!(spriteFinished(member) || member.status === "unavailable") || this.host.commands.has(id) ||
          this.memberWorkSaveRuns.has(id) || this.host.options?.sprites?.launches.active.has(member.sprite.name))
        throw new TeamError(409, "sprite-retirement-unavailable", "Stop the member and wait for active team operations to finish before discarding work.");
      await this.host.memberWork.retire(stored, member, true);
      return this.host.view(stored);
    });
  }
  private settleSprites(stored: Stored) {
    const { run } = stored;
    if (!run.members.some(member => member.sprite?.name)) return false;
    let pending = false;
    const latest = new Map(run.members.map(member => [member.cwd, member]));
    for (const member of run.members) {
      const name = member.sprite?.name;
      if (!name) continue;
      const state = this.host.options?.sprites?.ledger.get(name)?.state;
      const settled = () => Boolean((member.sprite?.collected && !member.sprite.scratchIssue) || member.savedWork?.state === "lost");
      if (state === "retiring" || state === "deleted" || !state && settled() && this.host.options?.sprites) {
        this.spriteRetries.delete(name);
        continue;
      }
      if (!spriteFinished(member)) {
        if (["blocked", "cancelled", "merged", "no-change", "ready-for-review"].includes(run.status)) pending = true;
        continue;
      }
      pending = true;
      if (this.retiringSprites.has(name) || this.host.commands.has(run.id) || stored.leftover ||
          stored.pending?.witness && !processesCleared(stored) || this.memberWorkSaveRuns.has(run.id) ||
          state === "creating" || this.host.options?.sprites?.launches.active.has(name) ||
          this.host.options?.sprites?.operations?.held?.(name)) continue;
      if (run.searches?.some(search => isOpen(search) && search.mode === "live" &&
          search.contestants.some(item => item.memberId === member.memberId && item.resultAt && !item.captured && !item.left))) continue;
      const retry = this.spriteRetries.get(name);
      if (retry && retry.after > (this.host.options?.now?.() ?? Date.now()) && !(retry.refusals && settled())) continue;
      this.spriteRetries.delete(name);
      const controller = new AbortController();
      this.memberWorkSaveControllers.set(name, controller);
      const task = (async () => {
        if (!settled()) {
          if (retry?.refusals === SPRITE_REFUSAL_LIMIT) return true;
          if (latest.get(member.cwd) !== member)
            throw new TeamError(409, "sprite-workspace-reused", "A replacement already uses the member's workspace. The host cannot overwrite its work.");
          this.host.assertRunPath(stored, member.cwd);
          await this.host.memberWork.collect(stored, member, controller.signal);
        }
        const saved = await this.host.enqueue(run.id, () => {
          if (this.host.closed || this.host.records.get(run.id) !== stored || stored.run !== run || !spriteFinished(member) || !settled()) return false;
          this.host.save(stored);
          return true;
        });
        if (saved && !controller.signal.aborted) await this.host.memberWork.retire(stored, member);
      })().catch(error => this.host.enqueue(run.id, () => {
        if (this.host.closed || this.host.records.get(run.id) !== stored) return;
        if (this.host.options?.sprites?.ledger.get(name)?.state === "deleted") return;
        const reason = error instanceof TeamError ? error.message : "The host could not preserve the member's Sprite.";
        const refusals = !settled() && error instanceof TeamError && rejectedSpriteWork.has(error.code) ? (retry?.refusals ?? 0) + 1 : 0;
        const paused = refusals >= SPRITE_REFUSAL_LIMIT;
        this.spriteRetries.set(name, { after: (this.host.options?.now?.() ?? Date.now()) + 60_000, refusals });
        const action = paused ? " Automatic collection paused after three refusals. The owner can retire the Sprite and discard uncollected work." : "";
        const text = `Member ${member.memberId} still has a pending Sprite retirement. ${reason}${action}`;
        if (!run.events.some(event => event.text === text)) this.host.event(stored, text);
        this.host.save(stored);
        return paused;
      })).then(async paused => {
        if (!paused || this.host.closed || settled() || !spriteFinished(member)) return;
        let after = Infinity;
        try { await this.host.memberWork.pause(stored, member); }
        catch { after = (this.host.options?.now?.() ?? Date.now()) + 60_000; }
        this.spriteRetries.set(name, { after, refusals: SPRITE_REFUSAL_LIMIT });
      }).catch(() => console.warn("Could not record a pending Sprite retirement.")).finally(() => {
        this.memberWorkSaveControllers.delete(name);
        this.retiringSprites.delete(name);
        this.memberWorkSaveTasks.delete(task);
      });
      this.retiringSprites.set(name, task);
      this.memberWorkSaveTasks.add(task);
    }
    return pending;
  }
  async deleteRecord(stored: Stored, waitForEvidence: boolean) {
    if (this.settleSprites(stored)) throw new TeamError(409, "sprite-retirement-pending", "The host is preserving the member Sprites before removing the team.");
    const id = stored.run.id;
    const wasDeleting = this.deletingRuns.has(id);
    this.deletingRuns.add(id);
    try {
      const finalView = this.host.view(stored);
      if (this.host.options?.events) {
        this.host.emit(stored, "run.deleted", [], {}, { status: stored.run.status });
        const flushed = this.host.flushOutbox(stored);
        const advanced = this.host.options.events.advance();
        if (!flushed || advanced.pending && advanced.blocked.length === 0) {
          const retention = this.host.retentionState(stored);
          retention.evidenceHeldAt ??= this.host.retentionNow();
          const heldFor = (this.host.options.now?.() ?? Date.now()) - Date.parse(retention.evidenceHeldAt);
          if (waitForEvidence && heldFor < EVIDENCE_WAIT_MS)
            throw new TeamError(503, "team-evidence-pending", "The team's run events are not yet in the evidence store; its record is kept until they are stored.");
          console.warn("Run events for a removed team were not stored; its record is removed anyway.");
        }
      }
      try { if (!stored.run.replay) this.host.persistRetiredRunId(id); }
      catch { throw new TeamError(500, "team-record-removal-failed", "The settled team's deletion tombstone could not be saved; its record was kept."); }
      for (const member of stored.run.members) this.host.entryQueue.remove(member.memberId);
      if (this.traces.inUse(this.host.config)) {
        await this.traces.forget(stored.run);
        try { await removeMemberTraces(this.host.config.stateDir, id); }
        catch { throw new TraceRemovalError(500, "team-record-removal-failed", "The settled team's member traces could not be removed; its record was kept."); }
      }
      try { await rmAsync(join(this.host.directory, `${id}.sealed`), { force: true }); }
      catch { throw new TeamError(500, "team-record-removal-failed", "The settled team's record could not be removed."); }
      this.host.commands.get(id)?.abort();
      this.host.commands.delete(id);
      this.host.records.delete(id);
      this.host.recorders.delete(id);
      this.host.entryBacklog.delete(id);
      this.host.evidence?.deleteRun(id);
      this.host.options?.changeBus?.publish({ kind: "teams", projectId: stored.run.projectId });
      this.host.options?.changeBus?.publish({ kind: "blackboard", runId: id, ...(stored.run.missionId ? { missionId: stored.run.missionId } : {}) });
      return finalView;
    } finally {
      if (!wasDeleting) this.deletingRuns.delete(id);
    }
  }
  removeRun(id: string): Promise<TeamView> {
    return this.host.fence.take(id, true, true, true).then(taken => this.host.enqueue(id, async () => {
      const stored = this.host.visible(id), run = stored.run;
      if (this.host.needsPublication(stored)) throw new TeamError(409, "head-not-published", "The integrated head must be published to GitHub before this run can be removed.");
      if (this.removingRuns.has(id)) throw new TeamError(409, "team-operation-running", "A background workspace removal is still running. Retry deletion after it settles.");
      this.assertRunRetentionSafe(stored);
      if (!(["cancelled", "merged", "no-change"].includes(run.status) && await this.membersSettled(stored)))
        throw new TeamError(409, "team-active", "Only a settled cancelled, merged or no-change run can be removed.");
      if (stored.pending?.witness || stored.leftover || taken?.leftover?.record.directory) this.confirmProcessesEnded(stored, taken);
      if (this.settleSprites(stored)) throw new TeamError(409, "sprite-retirement-pending", "The host is preserving the member Sprites before removing the team.");
      if (this.needsMemberWorkSaved(stored)) {
        this.startMemberWorkSave(stored);
        throw new TeamError(409, "member-work-not-saved", "Unfinished member work is being saved to GitHub before this run's workspaces are removed. Retry removal shortly.");
      }
      this.removingRuns.add(id);
      this.deletingRuns.add(id);
      try {
        if (!run.workspaceRemovedAt || filesystemEntryExists(teamRunDirectory(run.workspace))) {
          this.host.assertRunPath(stored, run.workspace);
          await removeTeamWorkspace(teamRunDirectory(run.workspace), this.host.config.teams?.commandPrefix, undefined, this.teamRoot(stored));
          run.workspaceRemovedAt ??= this.host.retentionNow();
          for (const member of run.members) member.workspaceRemovedAt ??= run.workspaceRemovedAt;
          this.host.event(stored, "Workspaces removed by the owner through removeRun after the run settled.");
          this.host.save(stored);
        }
        return await this.deleteRecord(stored, false);
      } finally {
        this.deletingRuns.delete(id);
        this.removingRuns.delete(id);
      }
    }));
  }
  private operationRunning(stored: Stored) {
    const census = stored.census?.pendingId === stored.pending?.id ? stored.census : undefined;
    return census?.state === "unknown"
      ? new TeamError(409, "team-operation-running", "The host cannot tell whether processes of this run's unfinished operation still run. After checking the host, state that they ended with `infinite team processes-ended RUN_ID`, then retry removal.")
      : new TeamError(409, "team-operation-running", "The host still sees, or cannot rule out, processes of this run's unfinished operation. Retry removal after they have exited.");
  }
  private confirmProcessesEnded(stored: Stored, taken: TakenCensus | undefined) {
    const state = taken && this.host.fence.apply(stored, taken);
    const pendingCleared = !stored.pending?.witness || (taken?.operation?.pendingId === stored.pending.id && processesCleared(stored));
    if (state !== undefined && pendingCleared && !stored.leftover) return;
    const left = state === undefined ? undefined : stored.leftover?.census?.state;
    if (!stored.leftover || !pendingCleared && left !== "running" && left !== "in-use") throw this.operationRunning(stored);
    if (stored.leftover.directory) throw left === "unknown"
      ? new TeamError(409, "team-leftover-unknown", "The host cannot tell whether a process uses this run's directories, so it keeps them. After checking the host, state that none does with `infinite team processes-ended RUN_ID`, then retry removal.")
      : new TeamError(409, "team-leftover-running", "The host sees a process using this run's directories, so it keeps them. Retry removal after it has exited.");
    if (left === "unknown") throw new TeamError(409, "team-leftover-unknown", "The host cannot tell whether a process an earlier command of this run left behind still runs, so it keeps this run's directories. After checking the host, state that it ended with `infinite team processes-ended RUN_ID`, then retry removal.");
    throw new TeamError(409, "team-leftover-running", "The host still sees a process an earlier command of this run left behind, or a process using this run's directory. Retry removal after it has exited.");
  }
  private async processesEnded(stored: Stored, witnessed: boolean) {
    const now = this.host.options?.now?.() ?? Date.now(), checked = stored.leftover?.census;
    const last = stored.pending && stored.census?.pendingId === stored.pending.id ? stored.census : undefined;
    if (witnessed && last && !processesCleared(stored)) return false;
    if (checked && now - Date.parse(checked.at) < CENSUS_TTL_MS) return false;
    const state = await this.host.refreshOperationCensus(stored, true, true);
    return state !== undefined && (!stored.pending?.witness || processesCleared(stored)) && !stored.leftover;
  }
  private async directoriesClear(stored: Stored) {
    const taken = await this.host.fence.take(stored.run.id, true, true, true);
    return taken !== undefined && this.host.fence.apply(stored, taken) !== undefined && !stored.leftover;
  }
  private async membersSettled(stored: Stored, operationEnded = false) {
    const { run } = stored;
    if (this.host.commands.has(run.id)) return false;
    if (stored.pending && !["cancelled", "merged", "no-change"].includes(run.status) && !operationEnded) return false;
    for (const member of run.members) {
      if (member.status === "stopped") continue;
      try { this.host.manager.meta(member.sessionId); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; }
      let state;
      try { state = await this.host.manager.state(member.sessionId); }
      catch { continue; }
      if (state.status !== "exited") {
        let dead;
        try { dead = await this.host.manager.confirmDeadTeamSession?.(member.sessionId, assignment(member), state); }
        catch { return false; }
        if (!dead || dead.status !== "exited") return false;
      }
      if (stored.halt === "cancel" && activeMember(member)) return false;
    }
    return true;
  }
  private memberIntegratedAt(stored: Stored, member: TeamMember) {
    if (member.status !== "stopped" || member.report?.kind !== "result") return undefined;
    const retention = this.host.retentionState(stored), existing = retention.integratedAt[member.memberId];
    if (existing) return existing;
    const integratedTask = member.role === "implementer" && stored.run.tasks.some(task => task.id === member.taskId && task.memberId === member.memberId && task.status === "integrated");
    const integratedEvent = [...stored.run.events].reverse().find(event => event.text === `${member.title} reported a result; its validated changes were integrated.`);
    if (!integratedTask && !(member.role === "integrator" && integratedEvent)) return undefined;
    const at = integratedEvent?.at ?? member.exitConfirmedAt ?? stored.run.updatedAt ?? stored.run.createdAt;
    retention.integratedAt[member.memberId] = at;
    return at;
  }
  private async reportRemovalFailure(stored: Stored, scope: string, error: unknown) {
    const retention = this.host.retentionState(stored);
    (retention.retryAt ??= {})[scope] = new Date((this.host.options?.now?.() ?? Date.now()) + REMOVAL_RETRY_MS).toISOString();
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as NodeJS.ErrnoException)?.code ?? (error as { constructor?: { name?: string } })?.constructor?.name ?? "unknown";
    const fingerprint = digest({ code, message });
    const seen = (retention.removalErrors[scope] ??= []);
    if (seen.includes(fingerprint)) return;
    const previousEvents = stored.run.events.slice();
    seen.push(fingerprint);
    this.host.event(stored, `Workspace removal under the retention policy failed (failure ${fingerprint.slice(0, 12)}); the host will retry. See docs/teams.md.`);
    try { this.host.save(stored); }
    catch (saveError) {
      seen.pop();
      stored.run.events = previousEvents;
      console.warn("Could not record a team workspace retention failure.", saveError);
    }
  }
  private removalBackoffActive(retention: RetentionState, scope: string, now: number) {
    const retryAt = retention.retryAt?.[scope];
    return retryAt !== undefined && now < Date.parse(retryAt);
  }
  private async removeRetainedRecord(stored: Stored) {
    const retention = this.host.retentionState(stored), now = this.host.options?.now?.() ?? Date.now();
    if (this.removalBackoffActive(retention, "traces", now)) return;
    try { await this.deleteRecord(stored, true); }
    catch (error) {
      if (error instanceof TraceRemovalError) (retention.retryAt ??= {}).traces = new Date(now + REMOVAL_RETRY_MS).toISOString();
      await this.reportRemovalFailure(stored, "record", error);
    }
  }
  async retire(stored: Stored) {
    const traces = this.traces.inUse(this.host.config) ? this.traces.settle(stored.run, this.traceHost()) : undefined;
    if (traces) { this.removalTasks.add(traces); void traces.finally(() => this.removalTasks.delete(traces)); }
    try {
      const { run } = stored, retention = this.host.retentionState(stored), policy = this.host.config.teams?.retention ?? DEFAULT_TEAM_RETENTION;
      if (!stored.run.replay && (run.status === "blocked" || run.status === "paused" || run.status === "cancelled")) await this.host.refreshOperationCensus(stored);
      if (this.settleSprites(stored) || stored.run.replay) return;
      if (this.removingRuns.has(run.id) || this.ownerPreventsRemoval(run) || this.hasPendingPreparationFrom(stored)) return;
      const statusAtStart = run.status;
      const runDirectory = teamRunDirectory(run.workspace);
      const now = this.host.options?.now?.() ?? Date.now();
      const elapsed = Math.max(0, now - Date.parse(retention.statusAt));
      const minutes = workspaceRetentionMinutes(run.status, policy);
      const retentionMs = minutes === undefined ? undefined : minutes * 60000;
      const removeRunInBackground = (startedAt: string) => this.removeOutsideQueue(stored,
        () => removeTeamWorkspace(runDirectory, this.host.config.teams?.commandPrefix, undefined, this.teamRoot(stored)),
        async () => {
          if (this.host.records.get(run.id) !== stored) return;
          for (const member of run.members) member.workspaceRemovedAt ??= startedAt;
          if (!run.events.some(event => event.text.startsWith("Workspaces removed under the retention policy after this ")))
            this.host.event(stored, `Workspaces removed under the retention policy after this ${run.status} run settled. See docs/teams.md.`);
          try { this.host.save(stored); } catch (error) { console.warn("Could not persist a removed team workspace marker.", error); }
          if (run.status === "cancelled" && !run.goal && !run.missionId && !this.ownerPreventsRemoval(run) && !this.hasPendingPreparationFrom(stored) && await this.membersSettled(stored))
            await this.removeRetainedRecord(stored);
        },
        async error => {
          if (this.host.records.get(run.id) !== stored) return;
          await this.reportRemovalFailure(stored, "workspaces", error);
        });

      if (!run.workspaceRemovedAt && !stored.leftover && !["cancelled", "merged", "no-change", "ready-for-review", "blocked"].includes(run.status)) {
        const memberRetentionMs = policy.memberMinutes * 60000;
        for (const member of run.members) {
          const anotherMemberSharesWorkspace = run.members.some(candidate => candidate !== member && candidate.cwd === member.cwd);
          if (stored.pending?.source?.cwd === member.cwd || anotherMemberSharesWorkspace) continue;
          if (run.searches?.some(search => isOpen(search) && search.contestants.some(item => item.memberId === member.memberId))) continue;
          if (!member.workspaceRemovedAt) {
            const integratedAt = this.memberIntegratedAt(stored, member);
            if (!integratedAt || now - Date.parse(integratedAt) < memberRetentionMs) continue;
            if (!filesystemEntryExists(member.cwd)) {
              member.workspaceRemovedAt = this.host.retentionNow();
              try { this.host.save(stored); }
              catch (error) { member.workspaceRemovedAt = undefined; console.warn("Could not persist a missing member workspace marker.", error); }
              continue;
            }
            member.workspaceRemovedAt = this.host.retentionNow();
            const previousEvents = run.events.slice();
            this.host.event(stored, "Member workspace removal under the retention policy started.");
            try { this.host.save(stored); }
            catch (error) {
              member.workspaceRemovedAt = undefined;
              run.events = previousEvents;
              console.warn("Could not persist a started member workspace removal.", error);
              continue;
            }
          } else if (!filesystemEntryExists(member.cwd) || this.removalBackoffActive(retention, `member:${member.memberId}`, now)) {
            continue;
          }
          this.removeOutsideQueue(stored,
            () => removeMemberWorkspace(runDirectory, member.cwd, this.host.config.teams?.commandPrefix, undefined, this.teamRoot(stored)),
            async removed => {
              if (this.host.records.get(run.id) !== stored) return;
              const removedEvent = `Member workspace removed under the retention policy after its integrated result was consumed (member ${member.memberId}). See docs/teams.md.`;
              if (removed && !run.events.some(event => event.text === removedEvent)) this.host.event(stored, removedEvent);
              try { this.host.save(stored); } catch (error) { console.warn("Could not persist a removed member workspace marker.", error); }
            },
            async error => {
              if (this.host.records.get(run.id) !== stored) return;
              await this.reportRemovalFailure(stored, `member:${member.memberId}`, error);
            });
          return;
        }
      }

      if (this.host.needsPublication(stored)) this.host.startPublication(stored);
      if (run.searches?.some(isOpen)) return;
      if (run.workspaceRemovedAt) {
        if (filesystemEntryExists(runDirectory)) {
          if (!this.removalBackoffActive(retention, "workspaces", now)) removeRunInBackground(run.workspaceRemovedAt);
          return;
        }
        let completionChanged = false;
        for (const member of run.members) if (!member.workspaceRemovedAt) {
          member.workspaceRemovedAt = run.workspaceRemovedAt;
          completionChanged = true;
        }
        const started = run.events.some(event => event.text === "Workspace removal under the retention policy started.");
        const completed = run.events.some(event => event.text.startsWith("Workspaces removed under the retention policy after this "));
        if (started && !completed) {
          this.host.event(stored, `Workspaces removed under the retention policy after this ${run.status} run settled. See docs/teams.md.`);
          completionChanged = true;
        }
        if (completionChanged) try { this.host.save(stored); } catch (error) { console.warn("Could not persist a completed team workspace removal.", error); }
        if (run.status === "blocked") await this.host.closeStaleBlockedRun(stored, policy.blockedHours);
        if (statusAtStart === "cancelled" && run.status === "cancelled" && !run.goal && !run.missionId && retentionMs !== undefined && elapsed >= retentionMs && await this.membersSettled(stored))
          await this.removeRetainedRecord(stored);
        return;
      }
      const retentionDue = retentionMs !== undefined && elapsed >= retentionMs;
      const retryDue = this.memberWorkRetryDue(stored, now);
      if (!retentionDue && !retryDue) return;
      const witnessed = (run.status === "blocked" || run.status === "cancelled") && Boolean(stored.pending?.witness);
      if (!(await this.membersSettled(stored, witnessed))) return;
      if (this.host.needsPublication(stored)) { this.host.startPublication(stored); return; }
      if (witnessed || (stored.leftover && retentionDue)) {
        if (!(await this.processesEnded(stored, witnessed))) return;
        if (run.status !== statusAtStart || this.host.commands.has(run.id) || this.removingRuns.has(run.id)) return;
      } else if (retentionDue) {
        if (!(await this.directoriesClear(stored))) return;
        if (run.status !== statusAtStart || this.host.commands.has(run.id) || this.removingRuns.has(run.id)) return;
      }
      if (this.needsMemberWorkSaved(stored)) { this.startMemberWorkSave(stored); return; }
      if (!retentionDue) return;
      const intakeEnded = intakeEndedByRemoval(run, stored.reviewIntake, this.host.config.github?.reviewFeedback?.enabled === true);
      run.workspaceRemovedAt = this.host.retentionNow();
      const settledKey = runEventKey("run.settled", run.id, [run.revision, "blocked", "workspace-removed"]);
      if (run.status === "blocked") this.host.emit(stored, "run.settled", [run.revision, "blocked", "workspace-removed"], {}, { status: "blocked", summary: runSummaryCounts(run) });
      const startedAt = run.workspaceRemovedAt, previousEvents = run.events.slice();
      this.host.event(stored, "Workspace removal under the retention policy started.");
      if (intakeEnded) this.host.event(stored, intakeEnded);
      try { this.host.save(stored); }
      catch (error) {
        run.workspaceRemovedAt = undefined;
        run.events = previousEvents;
        if (stored.outbox) stored.outbox = stored.outbox.filter(event => event.key !== settledKey);
        console.warn("Could not persist a started team workspace removal.", error);
        return;
      }
      removeRunInBackground(startedAt);
    } catch (error) {
      console.warn("Team workspace retention could not be evaluated; the run was left unchanged.", error);
    }
  }
}
