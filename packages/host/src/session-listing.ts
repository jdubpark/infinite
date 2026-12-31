import { readFileSync, statSync } from "node:fs";
import { applyLifecycle, initialAttention, isBuiltInProvider, oneShotPermissionOption, type Attention, type Prompt } from "@infinite/attention";
import { isCustomDriverId } from "./provider-registry.js";
import { TEAM_ROLE_VALUES } from "./team-role.js";
import { teamCommandSchema, teamLineupSchema, teamModelProfileSchema, teamProjectSchema } from "./team-types.js";
import { isSealedReceiptsMap, type SealedReceiptsMap } from "./operation-receipt-helpers.js";
import { EXECUTION_IDENTITIES, SESSION_PURPOSES, sessionHeadlessSchema, sessionRuntimeSchema, type Session, type WorkerState } from "./types.js";

export function withPromptOwner<T extends { attention: Attention }>(state: T, provider: Session["provider"]): T {
  const { attention } = state;
  if ((provider !== "codex" && isBuiltInProvider(provider)) || attention.state !== "needs-you" || !attention.prompt || attention.prompt.ownerOnly) return state;
  return { ...state, attention: { ...attention, prompt: { ...attention.prompt, ownerOnly: true } } };
}

export function publicAttention(att: Attention, owner?: Prompt["owner"]): Attention {
  const lastMessage = att.lastMessage?.slice(0, 280);
  const limit = att.limit ? { ...att.limit, message: att.limit.message.slice(0, 300) } : undefined;
  if (att.state !== "needs-you" || !att.prompt) return { ...att, lastMessage, ...(limit ? { limit } : {}) };
  const { tool, ...prompt } = att.prompt;
  return {
    ...att,
    ...(limit ? { limit } : {}),
    prompt: {
      ...prompt,
      ...(tool ? { tool: { name: tool.name, input: {} } } : {}),
      ...(oneShotPermissionOption(att.prompt) !== undefined ? { delegable: true } : {}),
      ...(owner ? { owner } : {}),
    },
    lastMessage,
  };
}
export function withDefaultAttention(state: Omit<WorkerState, "attention"> & { attention?: Attention }, now = new Date().toISOString()): WorkerState {
  if (state.attention) return state as WorkerState;
  const status = state.status === "exited" || state.status === "recording-error" ? state.status : "unavailable";
  return { ...state, attention: applyLifecycle(initialAttention(now, false), status, now) };
}

export interface StoredSession {
  session: Session;
  fingerprint: string;
  receipts?: SealedReceiptsMap;
}

const STATUSES = new Set<string>(["starting", "running", "exited", "unavailable", "recording-error"]);
const PURPOSES = new Set<string>(SESSION_PURPOSES);
const IDENTITIES = new Set<string>(EXECUTION_IDENTITIES);
const BACKENDS = new Set<string>(["infinite", "cmux"]);
const EXECUTION_LOCATIONS = new Set<string>(["cloud", "laptop"]);
const RESUME_SOURCES = new Set<string>(["hook", "protocol"]);
const TEAM_ROLES = new Set<string>([...TEAM_ROLE_VALUES, "mission-coordinator"]);
const PROTO_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function stripProtoKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => stripProtoKeys(item)) as unknown as T;
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (PROTO_KEYS.has(key)) continue;
    out[key] = stripProtoKeys(entry);
  }
  return out as T;
}

function invalidSessionMetadata(): never {
  throw new Error("Invalid session metadata");
}

function isValidTeamAssignment(value: unknown): boolean {
  return isRecord(value)
    && isNonEmptyString(value.runId)
    && isNonEmptyString(value.memberId)
    && isNonNegInt(value.revision)
    && typeof value.role === "string"
    && TEAM_ROLES.has(value.role)
    && (value.taskId === undefined || typeof value.taskId === "string")
    && (value.verificationRefused === undefined || value.verificationRefused === true)
    && (value.entryTools === undefined || value.entryTools === true)
    && (value.hostProfiles === undefined || value.hostProfiles === true);
}

function isValidTeamModelProfile(value: unknown, provider: string): boolean {
  const parsed = teamModelProfileSchema.safeParse(value);
  return parsed.success && parsed.data.provider === provider;
}

function isValidContextSource(value: unknown): boolean {
  return isRecord(value)
    && isNonEmptyString(value.projectId)
    && isNonNegInt(value.version)
    && (value.relationship === undefined || typeof value.relationship === "string");
}

function isValidHandoffPolicy(value: unknown): boolean {
  if (
    !isRecord(value)
    || !isNonEmptyString(value.sourceSessionId)
    || !isNonEmptyString(value.projectId)
    || !isNonEmptyString(value.path)
    || typeof value.userRequest !== "string"
    || !isNonEmptyString(value.workspaceDir)
    || value.maxMembers !== 16
    || value.parallelism !== 2
    || !teamLineupSchema.safeParse(value.lineup).success
    || (value.linear !== undefined && (!isRecord(value.linear) || !isNonEmptyString(value.linear.teamId) || (value.linear.projectId !== undefined && !isNonEmptyString(value.linear.projectId))))
    || (value.commandPrefix !== undefined && !teamCommandSchema.safeParse(value.commandPrefix).success)
  ) {
    return false;
  }
  const parsedProject = teamProjectSchema.safeParse(value.project);
  if (!parsedProject.success) return false;
  const project = parsedProject.data;
  const expectedMaxMinutes = project.handoffMinutes ?? 60;
  const expectedExtendMinutes = project.handoffExtendMinutes || undefined;
  const expectedMaxTotalMinutes = project.handoffMaxTotalMinutes || undefined;
  return value.maxMinutes === expectedMaxMinutes
    && value.extendMinutes === expectedExtendMinutes
    && value.maxTotalMinutes === expectedMaxTotalMinutes;
}

function normalizeHeadless(value: unknown): unknown {
  if (!isRecord(value) || value.allowlist === undefined) return value;
  if (!isStringArray(value.allowlist)) return value;
  const filtered = value.allowlist.filter(entry => entry.length > 0);
  if (filtered.length === value.allowlist.length) return value;
  const { allowlist: _allowlist, ...rest } = value;
  return filtered.length > 0 ? { ...rest, allowlist: filtered } : rest;
}

function isValidSession(session: Record<string, unknown>, expectedId: string): boolean {
  if (
    !isNonEmptyString(expectedId)
    || session.id !== expectedId
    || typeof session.provider !== "string"
    || !(isBuiltInProvider(session.provider) || isCustomDriverId(session.provider))
    || typeof session.title !== "string"
    || !isNonEmptyString(session.projectId)
    || !isNonEmptyString(session.cwd)
    || !isNonEmptyString(session.createdAt)
    || typeof session.status !== "string"
    || !STATUSES.has(session.status)
    || !isNonNegInt(session.contextVersion)
    || typeof session.context !== "string"
    || typeof session.initialPrompt !== "string"
  ) {
    return false;
  }
  if (session.headless !== undefined) {
    const normalized = normalizeHeadless(session.headless);
    if (!sessionHeadlessSchema.safeParse(normalized).success) return false;
    session.headless = normalized;
  }
  if (
    (session.purpose !== undefined && (typeof session.purpose !== "string" || !PURPOSES.has(session.purpose)))
    || (session.executionIdentity !== undefined && (typeof session.executionIdentity !== "string" || !IDENTITIES.has(session.executionIdentity)))
    || (session.configId !== undefined && !isNonEmptyString(session.configId))
    || (session.codeMode !== undefined && typeof session.codeMode !== "boolean")
    || (session.handoff !== undefined && (
      !isRecord(session.handoff)
      || (session.handoff.policy !== undefined && !isValidHandoffPolicy(session.handoff.policy))
      || (session.handoff.reason !== undefined && typeof session.handoff.reason !== "string")
    ))
    || (session.managedBy !== undefined && (
      !isRecord(session.managedBy)
      || session.managedBy.kind !== "mission"
      || !isNonEmptyString(session.managedBy.missionId)
      || (session.managedBy.teamId !== undefined && !isNonEmptyString(session.managedBy.teamId))
    ))
    || (session.team !== undefined && !isValidTeamAssignment(session.team))
    || (session.swarm !== undefined && (!isRecord(session.swarm) || !isNonEmptyString(session.swarm.runId) || (session.swarm.role !== "lane" && session.swarm.role !== "reviewer")))
    || (session.teamModelProfile !== undefined && !isValidTeamModelProfile(session.teamModelProfile, session.provider))
    || (session.workspaceTrusted !== undefined && session.workspaceTrusted !== true)
    || (session.backend !== undefined && (typeof session.backend !== "string" || !BACKENDS.has(session.backend)))
    || (session.machineId !== undefined && typeof session.machineId !== "string")
    || (session.executionLocation !== undefined && (typeof session.executionLocation !== "string" || !EXECUTION_LOCATIONS.has(session.executionLocation)))
    || (session.resumedFrom !== undefined && !isNonEmptyString(session.resumedFrom))
    || (session.resumeNativeSession !== undefined && (
      !isRecord(session.resumeNativeSession)
      || !isNonEmptyString(session.resumeNativeSession.id)
      || typeof session.resumeNativeSession.source !== "string"
      || !RESUME_SOURCES.has(session.resumeNativeSession.source)
    ))
    || (session.generatedTitle !== undefined && session.generatedTitle !== true)
    || (session.archivedAt !== undefined && !isNonEmptyString(session.archivedAt))
    || (session.pid !== undefined && (typeof session.pid !== "number" || !Number.isSafeInteger(session.pid) || session.pid <= 0))
    || (session.exitCode !== undefined && (typeof session.exitCode !== "number" || !Number.isSafeInteger(session.exitCode)))
    || (session.outputTailIncomplete !== undefined && session.outputTailIncomplete !== true)
    || (session.projectRoot !== undefined && typeof session.projectRoot !== "string")
    || (session.contextSources !== undefined && (!Array.isArray(session.contextSources) || !session.contextSources.every(isValidContextSource)))
    || (session.contextLinksVersion !== undefined && !isNonNegInt(session.contextLinksVersion))
    || (session.nativeArgs !== undefined && !isStringArray(session.nativeArgs))
    || (session.model !== undefined && !isNonEmptyString(session.model))
    || (session.runtime !== undefined && !sessionRuntimeSchema.safeParse(session.runtime).success)
    || (session.workspace !== undefined && (!isRecord(session.workspace) || typeof session.workspace.cwd !== "string" || !isStringArray(session.workspace.roots)))
  ) {
    return false;
  }
  return true;
}

export function parseStoredSession(expectedId: string): (raw: unknown) => StoredSession {
  return (raw: unknown): StoredSession => {
    if (!isRecord(raw) || !isNonEmptyString(raw.fingerprint) || !isRecord(raw.session)) {
      invalidSessionMetadata();
    }
    const session = stripProtoKeys(raw.session);
    if (!isValidSession(session, expectedId)) {
      invalidSessionMetadata();
    }
    if (raw.receipts !== undefined && !isSealedReceiptsMap(raw.receipts)) {
      invalidSessionMetadata();
    }
    return {
      session: session as unknown as Session,
      fingerprint: raw.fingerprint,
      ...(raw.receipts ? { receipts: raw.receipts as SealedReceiptsMap } : {}),
    };
  };
}

export const SETTLED_MS = 2000;

export type ListedSession = Omit<Session, "context" | "initialPrompt" | "generatedTitle" | "nativeArgs" | "model" | "handoff" | "codeMode" | "authorityStamp" | "provenance">;

export function withoutCodeMode<T extends Session>(session: T): Omit<T, "codeMode"> {
  const { codeMode: _codeMode, ...visible } = session;
  return visible;
}

export function listedSession(session: Session): ListedSession {
  const {
    context: _context,
    initialPrompt: _prompt,
    generatedTitle: _generatedTitle,
    nativeArgs: _nativeArgs,
    model: _model,
    handoff: _handoff,
    authorityStamp: _authorityStamp,
    provenance: _provenance,
    ...summary
  } = withoutCodeMode(session);
  return summary;
}

export const unavailableState = (at: string): WorkerState => ({
  status: "unavailable",
  seq: 0,
  screen: "",
  attention: applyLifecycle(initialAttention(at, false), "unavailable", at),
});

export function savedState(saved: WorkerState & { spriteJournalSeq?: number }, at: string): WorkerState {
  const { socketPath: _socketPath, permissionSocketPath: _permissionSocketPath, spriteJournalSeq: _spriteJournalSeq, ...visible } = saved;
  const status = visible.status === "exited" ? "exited" : "unavailable";
  return {
    ...visible,
    status,
    screen: "",
    attention: applyLifecycle(visible.attention ?? initialAttention(at, false), status, at),
  };
}

export type SavedStatus = { state: WorkerState; savedAt: string; socketPath?: string; permissionSocketPath?: string };

export function listedSavedState({ state, savedAt }: SavedStatus): WorkerState {
  const listed = savedState(state, savedAt);
  return { ...listed, attention: { ...listed.attention, lastActivityAt: state.attention?.lastActivityAt ?? savedAt } };
}

interface Entry<T> {
  key: string;
  value: T;
}

export function fileIdentity(info: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

export class SealedFileCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private lastNow = -Infinity;

  constructor(private readonly parse: (id: string, raw: string, mtimeMs: number) => T) {}

  read(id: string, file: string, now: number): T | undefined {
    const value = this.readShared(id, file, now);
    return this.entries.has(id) ? structuredClone(value) : value;
  }

  readShared(id: string, file: string, now: number): T | undefined {
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info) {
      this.entries.delete(id);
      return undefined;
    }
    const key = fileIdentity(info);
    const hit = this.entries.get(id);
    if (hit && hit.key === key) return hit.value;
    this.entries.delete(id);
    const value = this.parse(id, readFileSync(file, "utf8"), info.mtimeMs);
    if (now - Math.max(info.mtimeMs, info.ctimeMs) >= SETTLED_MS) {
      this.entries.set(id, { key, value });
    }
    return value;
  }

  invalidate(id: string) { this.entries.delete(id); }

  matches(id: string, file: string, value: T): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.value !== value) return false;
    const info = statSync(file, { throwIfNoEntry: false });
    return !!info && entry.key === fileIdentity(info);
  }

  retain(ids: Pick<ReadonlySet<string>, "has">, now: number) {
    if (now < this.lastNow) this.entries.clear();
    this.lastNow = now;
    for (const id of this.entries.keys()) if (!ids.has(id)) this.entries.delete(id);
  }

  revision(id: string): string | undefined {
    return this.entries.get(id)?.key;
  }
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isWorkerStateLive(state: WorkerState): boolean {
  return state.status === "running"
    || state.status === "starting"
    || ((state.status === "unavailable" || state.status === "recording-error") && (isPidAlive(state.pid) || isPidAlive(state.workerPid)));
}
