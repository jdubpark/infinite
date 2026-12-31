import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isBuiltInProvider, type Config } from "./types.js";
import type { Manager } from "./manager.js";
import type { TeamService } from "./teams.js";
import { handoffEnvelopeSchema, handoffObjective, handoffPathsOverlap, type HandoffPolicy, type HandoffRequest, type HandoffView } from "./handoff-types.js";
import { handoffLifecycle, type HandoffLifecycleStatus } from "./state-machine.js";
import { cleanTeamCheckpoint } from "./team-workspace.js";
import { unsealWith, writeSealed } from "./vault.js";

type Stored = Omit<HandoffView, "status"> & { status: HandoffLifecycleStatus; sessionId: string; projectId: string; teamId: string; stopId: string; acceptedAt: string; deadlineAt: string; request: HandoffRequest; policy: HandoffPolicy };
const handoffLifecycleStates = new Set<string>(handoffLifecycle.states);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
function parseStoredHandoff(expectedSessionId: string) {
  return (raw: unknown): Stored => {
    if (!isRecord(raw)) throw new Error("Invalid handoff record");
    if (
      raw.sessionId !== expectedSessionId
      || !isNonEmptyString(raw.projectId)
      || !isNonEmptyString(raw.teamId)
      || !isNonEmptyString(raw.stopId)
      || !isNonEmptyString(raw.acceptedAt)
      || !isNonEmptyString(raw.deadlineAt)
      || typeof raw.status !== "string"
      || !handoffLifecycleStates.has(raw.status)
      || (raw.reason !== undefined && typeof raw.reason !== "string")
      || !isRecord(raw.request)
      || !isRecord(raw.policy)
      || !isNonEmptyString(raw.policy.sourceSessionId)
      || !isNonEmptyString(raw.policy.projectId)
      || !isNonEmptyString(raw.policy.path)
    ) {
      throw new Error("Invalid handoff record");
    }
    return raw as Stored;
  };
}
type StartInProject = <T>(projectId: string, action: () => Promise<T>) => Promise<T>;
export class HandoffService {
  private readonly records = new Map<string, Stored>();
  private readonly settled = new Map<string, { view: HandoffView; revision: string }>();
  private readonly directory: string;
  private timer?: NodeJS.Timeout;
  private running = false;
  private busy = false;
  constructor(private readonly config: Config, private readonly key: Buffer, private readonly manager: Manager, private readonly teams: TeamService, private readonly startInProject: StartInProject, private readonly assertProjectAlone?: (sessionId: string, projectId: string) => Promise<void>) {
    this.directory = join(config.stateDir, "handoffs");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(this.directory).filter(name => /^[a-f0-9-]{36}\.sealed$/.test(name))) {
      const id = file.slice(0, -7), record = unsealWith(key, `handoff:${id}`, readFileSync(join(this.directory, file), "utf8"), parseStoredHandoff(id));
      this.records.set(id, record);
      if (!handoffLifecycle.isTerminal(record.status)) {
        try { manager.reserveHandoff(record.projectId); }
        catch { this.commit(record, "blocked", "The source project is no longer available in host configuration."); }
      }
    }
  }
  private save(record: Stored) { writeSealed(join(this.directory, `${record.sessionId}.sealed`), this.key, `handoff:${record.sessionId}`, record); }
  private commit(record: Stored, status: HandoffLifecycleStatus, reason?: string) {
    const nextStatus = handoffLifecycle.transition(record.status, status);
    const next: Stored = { ...record, status: nextStatus };
    if (reason === undefined) delete next.reason;
    else next.reason = reason;
    this.save(next);
    record.status = nextStatus;
    if (reason === undefined) delete record.reason;
    else record.reason = reason;
  }
  private discover(sessionId: string, exited = false): Stored | undefined {
    const previous = this.records.get(sessionId);
    if (previous) return previous;
    const kept = this.settled.get(sessionId);
    if (kept) { if (kept.revision === this.manager.metaRevision(sessionId)) return; this.settled.delete(sessionId); }
    const source = this.manager.meta(sessionId).session;
    const revision = this.manager.metaRevision(sessionId);
    if (!source.handoff?.policy) { if (revision) this.settled.set(sessionId, { view: { status: "unavailable", reason: source.handoff?.reason ?? "This session was created without a handoff capability." }, revision }); return; }
    const event = this.manager.handoffRequest(sessionId);
    if (!event) { if (exited && revision) this.settled.set(sessionId, { view: { status: "available" }, revision }); return; }
    const envelope = handoffEnvelopeSchema.parse(event.data);
    if (envelope.sessionId !== sessionId) throw new Error("Invalid handoff source");
    const policy = source.handoff.policy;
    const identityValid = policy.sourceSessionId === sessionId && policy.projectId === source.projectId;
    const record: Stored = { sessionId, projectId: source.projectId, teamId: randomUUID(), stopId: randomUUID(), acceptedAt: event.at,
      deadlineAt: new Date(Date.parse(event.at) + policy.maxMinutes * 60000).toISOString(), request: envelope.request, policy,
      status: identityValid ? "requested" : "blocked",
      ...(!identityValid ? { reason: "The handoff policy does not belong to its source session and project." } : {}) };
    this.save(record); this.records.set(sessionId, record);
    if (identityValid) this.manager.reserveHandoff(record.projectId);
    return record;
  }
  view(sessionId: string): HandoffView {
    const record = this.discover(sessionId);
    if (record) return { status: record.status, teamId: record.teamId, ...(record.reason ? { reason: record.reason } : {}) };
    const source = this.manager.meta(sessionId).session;
    return source.handoff?.policy ? { status: "available" } : { status: "unavailable", reason: source.handoff?.reason ?? "This session was created without a handoff capability." };
  }
  listedView(sessionId: string): HandoffView {
    if (this.records.has(sessionId)) return this.view(sessionId);
    const kept = this.settled.get(sessionId);
    if (kept && kept.revision === this.manager.metaRevision(sessionId)) return { ...kept.view };
    return this.view(sessionId);
  }
  activeForProject(projectId: string) {
    const project = this.config.projects.find(project => project.id === projectId);
    const canonical = project ? realpathSync(project.path) : undefined;
    return [...this.records.values()].some(record => (record.projectId === projectId || (canonical && handoffPathsOverlap(record.policy.path, canonical))) && !handoffLifecycle.isTerminal(record.status));
  }
  ownsActiveTeam(teamId: string) {
    return [...this.records.values()].some(record => record.teamId === teamId && !handoffLifecycle.isTerminal(record.status));
  }
  start() {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => void this.tick().catch(() => {}), 500); this.timer.unref(); void this.tick().catch(() => {});
  }
  close() { this.running = false; if (this.timer) clearInterval(this.timer); }
  private async tick() {
    if (this.busy || !this.running) return;
    this.busy = true;
    try {
      const listed = await this.manager.list(); const ids = new Set(listed.map(source => source.id)); for (const id of this.settled.keys()) if (!ids.has(id)) this.settled.delete(id); for (const source of listed) this.discover(source.id, source.status === "exited");
      for (const record of this.records.values()) {
        if (handoffLifecycle.isTerminal(record.status)) continue;
        try { await this.step(record); }
        catch (error) {
          if (handoffLifecycle.isTerminal(record.status)) {
            try { this.manager.releaseHandoff(record.projectId); } catch {}
            continue;
          }
          if (error && typeof error === "object" && "code" in error && error.code === "control-busy") {
            try { this.commit(record, "waiting-for-control", "The controlling client must detach before transfer."); } catch {}
            continue;
          }
          const reason = error instanceof Error ? error.message : "Handoff could not be confirmed; inspect the preserved source.";
          try {
            this.commit(record, "blocked", reason);
            this.manager.releaseHandoff(record.projectId);
          } catch {}
        }
      }
    } finally { this.busy = false; }
  }
  private async step(record: Stored) {
    try {
      const team = this.teams.get(record.teamId);
      if (team.handoff?.sourceSessionId !== record.sessionId || team.projectId !== record.projectId) throw new Error("Conflicting handoff team identity");
      if (!team.baseCommit && team.status !== "blocked") return;
      this.commit(record, team.baseCommit ? "started" : "blocked", team.baseCommit ? undefined : team.reason);
      this.manager.releaseHandoff(record.projectId);
      return;
    } catch (error) { if (!(error && typeof error === "object" && "code" in error && error.code === "team-not-found")) throw error; }
    if (Date.now() >= Date.parse(record.deadlineAt)) throw new Error("Handoff expired before team creation; the source and its edits were preserved.");
    const source = this.manager.meta(record.sessionId).session;
    if (record.policy.sourceSessionId !== record.sessionId || record.policy.projectId !== record.projectId || source.projectId !== record.projectId)
      throw new Error("The handoff policy no longer matches its source session and project.");
    const state = await this.manager.state(record.sessionId);
    if (state.control && state.control.expiresAt > Date.now()) {
      this.commit(record, "waiting-for-control", "The source yielded. Detach its controlling client to allow transfer."); return;
    }
    await this.startInProject(record.projectId, async () => {
      await this.manager.assertHandoffAlone(record.sessionId);
      await this.assertProjectAlone?.(record.sessionId, record.projectId);
      if (this.teams.activeForProject(record.projectId)) throw new Error("Another team is active in this project.");
      if (realpathSync(record.policy.path) !== record.policy.path) throw new Error("The source repository path changed.");
      if (!isBuiltInProvider(source.provider)) throw new Error("Handoff requires a built-in Claude or Codex session.");
      this.teams.assertHandoffPolicy(record.policy, source.provider);
      const objective = handoffObjective(record.policy, record.request);
      await cleanTeamCheckpoint(record.policy.path, record.request.checkpointHead, record.policy.commandPrefix);
      if (!this.running) return;
      this.commit(record, "stopping");
      const stopped = await this.manager.stopHandoffSession(record.sessionId, record.stopId);
      if (stopped.status !== "exited") return;
      await cleanTeamCheckpoint(record.policy.path, record.request.checkpointHead, record.policy.commandPrefix);
      this.commit(record, "creating");
      await this.teams.createForHandoff({ requestId: record.teamId, projectId: record.projectId, provider: record.policy.lineup.coordinator.provider,
        title: this.manager.meta(record.sessionId).session.title.slice(0, 100), objective, parallelism: record.request.parallelism },
        { sourceSessionId: record.sessionId, checkpointHead: record.request.checkpointHead, deadlineAt: record.deadlineAt, maxMembers: record.policy.maxMembers, project: record.policy.project,
          extendMinutes: record.policy.extendMinutes ?? 0, ceilingAt: new Date(Date.parse(record.acceptedAt) + (record.policy.maxTotalMinutes ?? record.policy.maxMinutes) * 60000).toISOString() }, record.policy);
      this.save(record);
    });
  }
}
