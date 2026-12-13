import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { applyLifecycle, initialAttention, type Attention } from "@infinite/attention";
import { prepareProviderLaunchEnv } from "./credential-bindings.js";
import { workerCall, type SocketTarget } from "./ipc.js";
import { ProviderAccountRegistry, resolveConfiguredProfileScope, type ResolvedProviderLaunch } from "./provider-accounts.js";
import { ContentError } from "./session-content.js";
import { isCollapsedPermissionPrompt, oneShotPermissionOption, permissionEvidenceHash } from "./team-permissions.js";
import type { RuntimeProcess } from "./team-retirement.js";
import type { TeamAssignment, TeamModelProfile } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { AgentProfile, Config, ControlLease, Project, Provider, Receipt, Session, TeamPermissionExpansionExpectation, WorkerState } from "./types.js";
import { unseal, writeSealed } from "./vault.js";

export function projectCwd(projectPath: string, cwd?: string): string {
  const root = realpathSync(projectPath);
  if (cwd === undefined || cwd === "") return root;
  if (isAbsolute(cwd) || cwd.includes("\\") || cwd.split("/").some(part => !part || part === "." || part === "..") || /[\x00-\x1f\x7f]/.test(cwd))
    throw new ContentError("The session directory must be inside its project", 400);
  const directory = realpathSync(resolve(root, cwd));
  const child = relative(root, directory);
  if (isAbsolute(child) || child === ".." || child.startsWith("../") || !statSync(directory).isDirectory())
    throw new ContentError("The session directory must be inside its project", 400);
  return directory;
}

export function publicAttention(att: Attention): Attention {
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
    },
    lastMessage,
  };
}

export function withDefaultAttention(state: Omit<WorkerState, "attention"> & { attention?: Attention }, now = new Date().toISOString()): WorkerState {
  if (state.attention) return state as WorkerState;
  const status = state.status === "exited" || state.status === "recording-error" ? state.status : "unavailable";
  return { ...state, attention: applyLifecycle(initialAttention(now, false), status, now) };
}

export function mergeRecordedRuntimeTree(known: RuntimeProcess[], current: RuntimeProcess[]): RuntimeProcess[] {
  const prior = new Map(known.map(row => [row.pid, row]));
  const observed = new Map(current.map(row => [row.pid, row]));
  for (const row of known) {
    const now = observed.get(row.pid);
    if (now && now.born !== row.born) throw new TeamError(409, "runtime-identity-changed", "A recorded process ID now belongs to a different process.");
  }
  const roots = new Set(known.filter(row => {
    const now = observed.get(row.pid);
    return now?.born === row.born && !now.state.startsWith("Z");
  }).map(row => row.pid));
  for (;;) {
    const before = roots.size;
    for (const row of current) if (roots.has(row.parent)) roots.add(row.pid);
    if (roots.size === before) break;
  }
  for (const row of current) if (roots.has(row.pid)) {
    if (row.pid <= 1 || row.pid === process.pid) throw new TeamError(409, "runtime-identity-changed", "The runtime tree contains an unsafe process identity.");
    const old = prior.get(row.pid);
    if (old && old.born !== row.born) throw new TeamError(409, "runtime-identity-changed", "A discovered process ID now belongs to a different process.");
    prior.set(row.pid, row);
  }
  return [...prior.values()];
}

export function resolveSessionAccountGate(
  config: Config,
  key: Buffer,
  existingRegistry: ProviderAccountRegistry | undefined,
  input: {
    provider: Provider;
    project: Project;
    accountId?: string;
    providerInstanceId?: string;
    teamModelProfile?: TeamModelProfile;
  },
): { registry?: ProviderAccountRegistry; selection?: ResolvedProviderLaunch } {
  const accountId = input.accountId ?? input.teamModelProfile?.accountId;
  const providerInstanceId = input.providerInstanceId ?? input.teamModelProfile?.providerInstanceId;
  const quotaPoolId = input.teamModelProfile?.quotaPoolId;
  if (
    !existingRegistry
    && !config.providerAccounts
    && input.project.authorizedAccounts === undefined
    && accountId === undefined
    && providerInstanceId === undefined
  ) {
    return {};
  }
  const registry = existingRegistry ?? new ProviderAccountRegistry(config, key);
  const selection = registry.resolveLaunchSelection({
    provider: input.provider,
    project: input.project,
    accountId,
    providerInstanceId,
    ...(quotaPoolId !== undefined ? { quotaPoolId } : {}),
  });
  return { registry, selection };
}

export function resolveManagerProfileScope(
  config: Config,
  registry: ProviderAccountRegistry | undefined,
  provider: Provider,
  projectId: string,
  profile?: Pick<TeamModelProfile, "accountId" | "providerInstanceId" | "quotaPoolId">,
): { accountId?: string; providerInstanceId?: string; quotaPoolId?: string } {
  const project = config.projects.find(item => item.id === projectId);
  if (registry) {
    return registry.peekQuotaScope({
      provider,
      ...(project ? { project } : {}),
      ...(profile?.accountId !== undefined ? { accountId: profile.accountId } : {}),
      ...(profile?.providerInstanceId !== undefined ? { providerInstanceId: profile.providerInstanceId } : {}),
      ...(profile?.quotaPoolId !== undefined ? { quotaPoolId: profile.quotaPoolId } : {}),
    });
  }
  return resolveConfiguredProfileScope(config, projectId, provider, profile);
}

export function materializeSessionAccountProfile(
  config: Config,
  profile: AgentProfile,
  selection: ResolvedProviderLaunch | undefined,
): { profile: AgentProfile; providerAccountEnv?: Record<string, string> } {
  if (!selection) return { profile };
  const prepared = prepareProviderLaunchEnv(config, selection);
  const override = selection.instance.agentOverride;
  const mergedProfile: AgentProfile = override
    ? {
        ...profile,
        ...(override.command ? { command: override.command } : {}),
        ...(override.args ? { args: [...override.args] } : {}),
        ...(override.appServerCommand ? { appServerCommand: override.appServerCommand } : {}),
        ...(override.appServerArgs ? { appServerArgs: [...override.appServerArgs] } : {}),
      }
    : profile;
  return { profile: mergedProfile, providerAccountEnv: prepared.env };
}

export async function stopWorkerForThread(
  socketTarget: Exclude<SocketTarget, string>,
  readState: (id: string) => Promise<WorkerState>,
  sessionId: string,
  requestId: string,
): Promise<WorkerState> {
  const current = await readState(sessionId);
  if (current.status === "exited" || current.status === "unavailable") return current;
  const actor = { id: `host-thread-stop:${requestId}`, label: "Host thread switch" };
  let lease: ControlLease | undefined;
  try {
    if (current.capabilities?.inputControl) {
      lease = await workerCall<ControlLease>(socketTarget, sessionId, { op: "control", action: "claim", actor, takeover: true }).catch(() => undefined);
    }
    await workerCall(socketTarget, sessionId, {
      op: "stop",
      requestId,
      ...(lease ? { actor, leaseId: lease.id } : {}),
    }).catch(() => undefined);
  } finally {
    if (lease) {
      await workerCall(socketTarget, sessionId, { op: "control", action: "release", actor, leaseId: lease.id }).catch(() => undefined);
    }
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    const next = await readState(sessionId);
    if (next.status === "exited" || next.status === "unavailable") return next;
    await new Promise(done => setTimeout(done, 50));
  }
  return readState(sessionId);
}

export async function deliverWorkerThreadInput(
  socketTarget: Exclude<SocketTarget, string>,
  readState: (id: string) => Promise<WorkerState>,
  sessionId: string,
  requestId: string,
  text: string,
  submit = true,
): Promise<Receipt> {
  const current = await readState(sessionId);
  if (current.status !== "running") throw new ContentError("Target session is not running", 409);
  const actor = { id: `host-thread-input:${requestId}`, label: "Host thread dispatcher" };
  let lease: ControlLease | undefined;
  try {
    if (current.capabilities?.inputControl) {
      lease = await workerCall<ControlLease>(socketTarget, sessionId, { op: "control", action: "claim", actor });
    }
    const callInput = (payloadText: string) =>
      workerCall<Receipt>(socketTarget, sessionId, {
        op: "input",
        requestId,
        text: payloadText,
        submit,
        ...(lease ? { actor, leaseId: lease.id } : {}),
      });
    if (!text.includes("\n")) return await callInput(text);
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        return await callInput(text);
      } catch (error) {
        if (!/multiline paste/i.test(error instanceof Error ? error.message : String(error))) throw error;
        await new Promise(done => setTimeout(done, 200));
      }
    }
    try {
      return await callInput(text);
    } catch (error) {
      if (!/multiline paste/i.test(error instanceof Error ? error.message : String(error))) throw error;
      return await callInput(text.replace(/\r?\n+/g, " "));
    }
  } finally {
    if (lease) {
      await workerCall(socketTarget, sessionId, { op: "control", action: "release", actor, leaseId: lease.id }).catch(() => undefined);
    }
  }
}

interface StoredTeamPermissionExpansion {
  digest: string;
  promptKey: string;
  receipt: Receipt;
  at: string;
}

interface TeamPermissionExpansionLedger {
  version: 1;
  requests: Record<string, StoredTeamPermissionExpansion>;
  prompts: Record<string, string>;
}

export async function expandTeamPermissionOnceHelper(input: {
  config: Config;
  key: Buffer;
  socketTarget: Exclude<SocketTarget, string>;
  session: Session;
  readState: (id: string) => Promise<WorkerState>;
  sessionId: string;
  requestId: string;
  team: TeamAssignment;
  expected: TeamPermissionExpansionExpectation;
}): Promise<Receipt> {
  const { config, key, socketTarget, session, readState, sessionId, requestId, team, expected } = input;
  const stored = session.team;
  const validAssignment = (value: unknown): value is TeamAssignment => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const candidate = value as Partial<TeamAssignment>;
    return typeof candidate.runId === "string" && typeof candidate.memberId === "string" &&
      Number.isInteger(candidate.revision) &&
      ["permission-coordinator", "project-manager", "scout", "implementer", "integrator", "reviewer", "delivery", "intent-checker", "evaluator", "judge"].includes(candidate.role ?? "") &&
      (candidate.taskId === undefined || typeof candidate.taskId === "string");
  };
  const sameAssignment = (left: TeamAssignment | undefined, right: TeamAssignment) =>
    Boolean(left && left.runId === right.runId && left.memberId === right.memberId &&
      left.revision === right.revision && left.role === right.role && left.taskId === right.taskId);
  if (!validAssignment(team) || !/^[a-f0-9-]{36}$/i.test(requestId) || !expected ||
      !Number.isInteger(expected.promptId) || expected.promptId < 1 ||
      !/^[a-f0-9]{64}$/i.test(expected.promptHash) || !/^[a-f0-9]{64}$/i.test(expected.evidenceHash) ||
      typeof expected.targetCwd !== "string" || expected.targetCwd.length < 1 || expected.targetCwd.length > 4096 ||
      typeof expected.expiresAt !== "string" || !Number.isFinite(Date.parse(expected.expiresAt)))
    throw new ContentError("The collapsed permission expansion request is incomplete or does not match the team assignment", 403);

  const requestIdentity = {
    sessionId,
    requestId,
    assignment: { runId: team.runId, memberId: team.memberId, revision: team.revision, role: team.role, taskId: team.taskId ?? null },
    expected: {
      promptId: expected.promptId, promptHash: expected.promptHash, evidenceHash: expected.evidenceHash,
      targetCwd: expected.targetCwd, expiresAt: expected.expiresAt,
    },
  };
  const digest = createHash("sha256").update(JSON.stringify(requestIdentity)).digest("hex");
  const promptKey = createHash("sha256").update(JSON.stringify({
    promptId: expected.promptId, promptHash: expected.promptHash, evidenceHash: expected.evidenceHash,
  })).digest("hex");
  const file = join(config.stateDir, "sessions", sessionId, "team-permission-expansions.sealed");
  const scope = `${sessionId}:team-permission-expansions`;
  let ledger: TeamPermissionExpansionLedger = { version: 1, requests: {}, prompts: {} };
  if (existsSync(file)) {
    try {
      const saved = unseal<TeamPermissionExpansionLedger>(key, scope, readFileSync(file, "utf8"));
      if (!saved || saved.version !== 1 || !saved.requests || typeof saved.requests !== "object" ||
          Array.isArray(saved.requests) || !saved.prompts || typeof saved.prompts !== "object" || Array.isArray(saved.prompts))
        throw new Error("Invalid expansion ledger");
      ledger = saved;
    } catch {
      throw new ContentError("The existing permission expansion receipt cannot be authenticated", 409);
    }
  }
  const previous = ledger.requests[requestId];
  if (previous) {
    if (previous.digest !== digest || previous.promptKey !== promptKey)
      throw new ContentError("Request ID already belongs to different permission expansion arguments", 409);
    return { ...previous.receipt };
  }
  const promptOwner = ledger.prompts[promptKey];
  if (promptOwner) throw new ContentError("This collapsed prompt already has a permission expansion request", 409);
  if (!stored || !sameAssignment(stored, team))
    throw new ContentError("The permission expansion does not match the current team assignment", 403);

  const assertEligible = (state: WorkerState, leaseId?: string) => {
    if (Date.parse(expected.expiresAt) <= Date.now())
      throw new ContentError("The permission expansion request expired");
    if (session.provider !== "codex" || session.runtime?.transport !== "pty" || session.runtime.nativeUi ||
        state.status !== "running" || state.runtime?.transport !== "pty" || state.runtime.nativeUi)
      throw new ContentError("The assigned team member has no running managed Codex terminal");
    if (state.control && (!leaseId || state.control.id !== leaseId))
      throw new ContentError("A person currently controls this session", 409);
    const prompt = state.attention.prompt;
    if (state.attention.state !== "needs-you" || !prompt || prompt.id !== expected.promptId ||
        prompt.hash !== expected.promptHash || permissionEvidenceHash(prompt) !== expected.evidenceHash ||
        !isCollapsedPermissionPrompt(prompt))
      throw new ContentError("The assigned Codex prompt is no longer the expected collapsed command", 409);
  };

  let canonicalCwd: string;
  try { canonicalCwd = realpathSync(session.cwd); }
  catch { throw new ContentError("The assigned team working directory is unavailable"); }
  if (expected.targetCwd !== canonicalCwd)
    throw new ContentError("The permission expansion targets a different working directory", 403);
  assertEligible(await readState(sessionId));

  const actor = { id: `team-permission-expand:${requestId}`, label: "Team permission display expansion" };
  let lease: ControlLease | undefined;
  try {
    lease = await workerCall<ControlLease>(socketTarget, sessionId, {
      op: "control", action: "claim", actor,
    });
    const controlled = await readState(sessionId);
    if (!lease?.id || controlled.control?.id !== lease.id)
      throw new ContentError("The team member control lease changed before display expansion", 409);
    assertEligible(controlled, lease.id);

    const receipt: Receipt = { requestId, state: "uncertain", seq: controlled.seq };
    ledger.requests[requestId] = { digest, promptKey, receipt, at: new Date().toISOString() };
    ledger.prompts[promptKey] = requestId;
    writeSealed(file, key, scope, ledger);

    try {
      const result = await workerCall<Receipt>(socketTarget, sessionId, {
        op: "team-permission-expand", requestId, targetSessionId: sessionId, assignment: stored,
        expected: requestIdentity.expected, actor, leaseId: lease.id,
      }, 12000);
      if (result?.requestId === requestId && (result.state === "delivered" || result.state === "uncertain") &&
          Number.isSafeInteger(result.seq) && result.seq >= 0) {
        ledger.requests[requestId].receipt = { ...result };
        writeSealed(file, key, scope, ledger);
        return { ...result };
      }
      return { ...receipt };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === "string" && ["unsupported", "prompt-changed", "control-busy", "control-lost"].includes(code)) {
        delete ledger.requests[requestId];
        if (ledger.prompts[promptKey] === requestId) delete ledger.prompts[promptKey];
        writeSealed(file, key, scope, ledger);
        throw error;
      }
      return { ...receipt };
    }
  } finally {
    if (lease) {
      try { await workerCall(socketTarget, sessionId, { op: "control", action: "release", actor, leaseId: lease.id }); }
      catch { }
    }
  }
}
