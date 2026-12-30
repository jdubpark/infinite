import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  BoardSnapshot,
  DecisionQueueSnapshot,
  DeepView,
  DeviceRole,
  ProjectGroupSummary,
  PtyHandoffRequest,
  ResourcesSnapshot,
  RunWorkbenchOptions,
  WorkbenchApi,
  WorkbenchRunResult,
  WorkspaceId,
  XtermPreviewHandlers,
  XtermPreviewSource,
} from "@infinite/tui";
import { chooseTeamBrief, summaryMember, teamBriefMembers } from "@infinite/attention";
import { buildSwarm, type SwarmInput } from "@infinite/attention/swarm";
import { createClientApi, originOf, requireDirect, type ClientApi, type ClientConfig, type ClientTransport } from "./client-api.js";
import { localDraftStore } from "./client-draft-store.js";
import { attachNativeCodex } from "./client-native.js";
import { attachNativeOpenCode } from "./client-opencode.js";
import { terminalConnection, TerminalControlError } from "./client-transport.js";
import type { ProjectGroupList } from "./project-group-types.js";
import { boundTeamProject } from "./team-cli.js";
import type { Session } from "./types.js";

type CliOptions = Record<string, string | boolean>;

export const teamBriefs: NonNullable<RunWorkbenchOptions["teamBriefs"]> = {
  members: teamBriefMembers,
  choose: (team, rows) => chooseTeamBrief(rows, summaryMember(team)?.sessionId),
};

type MeResponse = {
  role?: string;
  machine?: { label?: string };
  terminal?: { stream?: boolean; raw?: boolean; duplex?: boolean; snapshot?: boolean; control?: boolean };
  nativeUi?: string[];
  projects?: { id: string; name: string }[];
};

export type TuiRuntimeGateOptions = {
  json?: boolean;
  runtimeOverride?: boolean;
  stdin?: { isTTY?: boolean };
  stdout?: { isTTY?: boolean };
  env?: Record<string, string | undefined>;
};

export type LaunchWorkbenchOptions = {
  api: ClientApi & { transport?: ClientTransport };
  config: ClientConfig;
  configPath: string;
  initialWorkspace?: WorkspaceId;
  initialDeepView?: DeepView;
  projectFlag?: string | boolean;
  mouse?: boolean;
  cwd?: string;
  env?: Record<string, string | undefined>;
  runWorkbenchFn?: (options: RunWorkbenchOptions) => Promise<WorkbenchRunResult>;
};

export type BareTtyDeps = {
  stdin?: { isTTY?: boolean };
  stdout?: { isTTY?: boolean; write: (chunk: string) => unknown };
  stderr?: { write: (chunk: string) => unknown };
  env?: Record<string, string | undefined>;
  configPath?: string;
  launch?: (options: LaunchWorkbenchOptions) => Promise<WorkbenchRunResult>;
};

export type OpenTarget = {
  workspace: WorkspaceId;
  deepView?: DeepView;
};

const clean = (value: unknown): string => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();

const WORKSPACES = new Set<WorkspaceId>(["board", "decisions", "swarm", "sessions", "system"]);

export function shouldUseNativeTui(options: TuiRuntimeGateOptions = {}): boolean {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;
  return Boolean(
    stdout.isTTY
    && stdin.isTTY
    && !options.json
    && !options.runtimeOverride
    && env.INFINITE_LEGACY_TUI !== "1",
  );
}

export function formatUnpairedTtyHint(configPath: string): string {
  return [
    "Infinite CLI workbench",
    "",
    "This device is not paired with an Infinite host yet.",
    "",
    "Pair this device:",
    "  infinite pair https://HOST --token-file FILE",
    "",
    "Inspect all commands:",
    "  infinite --help",
    "",
    `Client settings: ${configPath}`,
  ].join("\n");
}

function normalizeRole(role: string | undefined): DeviceRole {
  if (role === "owner" || role === "controller" || role === "viewer") return role;
  return "viewer";
}

function rewriteApiPath(path: string): string {
  if (path === "/resources" || path.startsWith("/resources?")) {
    return `/machine${path}`;
  }
  return path;
}

function normalizeResourcesPayload(raw: unknown): ResourcesSnapshot {
  const record = (raw && typeof raw === "object" && !Array.isArray(raw))
    ? raw as Record<string, unknown>
    : {};
  const capturedAt = typeof record.capturedAt === "string" ? record.capturedAt : new Date().toISOString();
  const cpu = (record.cpu && typeof record.cpu === "object" && !Array.isArray(record.cpu))
    ? record.cpu as Record<string, unknown>
    : undefined;
  const memory = (record.memory && typeof record.memory === "object" && !Array.isArray(record.memory))
    ? record.memory as Record<string, unknown>
    : undefined;
  const cpuPercent = typeof record.cpuPercent === "number"
    ? record.cpuPercent
    : typeof cpu?.usagePercent === "number"
      ? cpu.usagePercent
      : undefined;
  const memoryTotalBytes = typeof record.memoryTotalBytes === "number"
    ? record.memoryTotalBytes
    : typeof memory?.totalBytes === "number"
      ? memory.totalBytes
      : undefined;
  const memoryUsedBytes = typeof record.memoryUsedBytes === "number"
    ? record.memoryUsedBytes
    : typeof memory?.totalBytes === "number" && typeof memory?.availableBytes === "number"
      ? Math.max(0, memory.totalBytes - memory.availableBytes)
      : undefined;
  return {
    capturedAt,
    ...(cpuPercent !== undefined ? { cpuPercent } : {}),
    ...(memoryUsedBytes !== undefined ? { memoryUsedBytes } : {}),
    ...(memoryTotalBytes !== undefined ? { memoryTotalBytes } : {}),
    raw: record,
  };
}

export function adaptClientApiToWorkbenchApi(api: ClientApi): WorkbenchApi {
  return {
    request(path, body, signal, headers, method) {
      return api.request(rewriteApiPath(path), body, signal, headers, method);
    },
    async json<T>(
      path: string,
      body?: unknown,
      signal?: AbortSignal,
      headers?: Record<string, string>,
      method?: string,
      timeoutMs?: number,
    ): Promise<T> {
      const rewritten = rewriteApiPath(path);
      const data = await api.json<unknown>(rewritten, body, signal, headers, method, timeoutMs);
      if (path === "/resources" || path.startsWith("/resources?")) {
        return normalizeResourcesPayload(data) as T;
      }
      return data as T;
    },
  };
}

export function swarmReader(api: ClientApi): NonNullable<RunWorkbenchOptions["readSwarm"]> {
  return async signal => {
    const read = <T>(path: string) => api.json<T>(path, undefined, signal);
    const [{ providerCapabilities }, sessions, teams, missions] = await Promise.all([
      read<Pick<SwarmInput, "providerCapabilities">>("/me"), read<Pick<SwarmInput, "sessions">>("/sessions"),
      read<Pick<SwarmInput, "teams">>("/teams?view=list"), read<Pick<SwarmInput, "missions">>("/missions"),
    ]);
    return buildSwarm({ ...sessions, ...teams, ...missions, providerCapabilities, now: Date.now() });
  };
}

export function resolveBoundProjectForCwd(
  config: ClientConfig,
  configPath: string,
  projects: readonly ProjectGroupSummary[],
  cwd = process.cwd(),
): string | null {
  let bound: string | undefined;
  try {
    bound = boundTeamProject(config, configPath, cwd);
  } catch {
    bound = undefined;
  }
  const matchId = (candidate: string | undefined): string | null => {
    if (!candidate) return null;
    const direct = projects.find(p => p.id === candidate);
    if (direct) return direct.id;
    const viaRepo = projects.find(p => p.repoProjectIds?.includes(candidate));
    if (viaRepo) return viaRepo.id;
    return null;
  };
  return matchId(bound) ?? matchId(config.projectId);
}

function matchRequestedProject(projects: readonly ProjectGroupSummary[], requested: string): string | null {
  const direct = projects.find(p => p.id === requested);
  if (direct) return direct.id;
  const viaRepo = projects.find(p => p.repoProjectIds?.includes(requested));
  if (viaRepo) return viaRepo.id;
  return null;
}

function toProjectGroupSummaries(groups: ProjectGroupList | null, me: MeResponse | null): ProjectGroupSummary[] {
  if (groups && Array.isArray(groups.groups) && groups.groups.length > 0) {
    return groups.groups.map(group => ({
      id: group.id,
      name: group.name,
      hidden: group.hidden,
      repoProjectIds: group.repos.flatMap(repo => [repo.projectId, ...repo.checkouts.map(c => c.projectId)]),
    }));
  }
  if (Array.isArray(me?.projects)) {
    return me.projects.map(project => ({ id: project.id, name: project.name, repoProjectIds: [project.id] }));
  }
  return [];
}

function createTerminalOutputFilter() {
  let pending = "";
  return (text: string) => {
    pending += text;
    let rendered = "";
    while (pending) {
      const escape = pending.indexOf("\x1b");
      if (escape < 0) { rendered += pending; pending = ""; break; }
      rendered += pending.slice(0, escape);
      pending = pending.slice(escape);
      if (pending.length < 2) break;
      if (pending[1] === "[") {
        const csi = pending.match(/^\x1b\[[0-?]*[ -/]*[@-~]/)?.[0];
        if (!csi) { if (pending.length < 1024) break; pending = pending.slice(1); continue; }
        if (!/[cn]$/.test(csi) && csi !== "\x1b[?u" && !csi.endsWith("$p") && !/^\x1b\[(?:14|16|18|19|20|21)t$/.test(csi)) {
          rendered += csi;
        }
        pending = pending.slice(csi.length);
      } else if (pending[1] === "]") {
        const end = /\x07|\x1b\\/.exec(pending);
        if (!end) { if (pending.length < 65536) break; pending = ""; break; }
        const osc = pending.slice(0, end.index + end[0].length);
        if (!osc.startsWith("\x1b]52;") && !/^\x1b\](?:4|10|11|12);.*\?/.test(osc)) rendered += osc;
        pending = pending.slice(osc.length);
      } else {
        rendered += pending.slice(0, 2);
        pending = pending.slice(2);
      }
    }
    return rendered;
  };
}

function resolveClientTransport(api: ClientApi & { transport?: ClientTransport }, config: ClientConfig): { transport: ClientTransport; owned: boolean } {
  if (api.transport) return { transport: api.transport, owned: false };
  if (config.relay) return { transport: createClientApi(config).transport, owned: true };
  return { transport: { kind: "direct", origin: config.origin, token: config.token }, owned: false };
}

function createMonitorPreviewSource(
  transport: ClientTransport,
  fallback: XtermPreviewSource,
  duplexSupported: boolean,
): XtermPreviewSource {
  return {
    async subscribe(sessionId: string, handlers: XtermPreviewHandlers, signal: AbortSignal): Promise<void> {
      if (!duplexSupported || (transport.kind === "direct" && typeof WebSocket !== "function")) {
        await fallback.subscribe(sessionId, handlers, signal);
        return;
      }
      const conn = terminalConnection(transport, sessionId, 0, signal, {
        snapshot: true,
        control: false,
      });
      try {
        for await (const page of conn.pages()) {
          if (signal.aborted) break;
          if (page.snapshot?.ansi) {
            handlers.onSnapshot(page.snapshot.ansi, page.snapshot.cols, page.snapshot.rows);
          }
          for (const event of page.events ?? []) {
            if (event.type === "output" && typeof event.data?.text === "string") {
              handlers.onOutput(event.data.text);
            }
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        try {
          await fallback.subscribe(sessionId, handlers, signal);
        } catch (fallbackError) {
          handlers.onError?.(fallbackError instanceof Error ? fallbackError : error instanceof Error ? error : new Error("Preview disconnected."));
        }
      }
    },
  };
}

async function runInteractivePtyHandoff(
  transport: ClientTransport,
  role: DeviceRole,
  session: Session,
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Interactive PTY handoff requires a TTY.");
  }
  const abort = new AbortController();
  const canControl = role === "owner";
  const filter = createTerminalOutputFilter();
  const conn = terminalConnection(transport, session.id, 0, abort.signal, {
    snapshot: true,
    control: canControl,
  });
  let interactive = false;
  let renewal: ReturnType<typeof setInterval> | undefined;
  const finish = () => {
    if (!abort.signal.aborted) abort.abort();
  };
  const sendSize = () => {
    if (!interactive || abort.signal.aborted) return;
    const cols = Math.max(20, Math.min(240, process.stdout.columns || 120));
    const rows = Math.max(5, Math.min(100, process.stdout.rows || 32));
    try { conn.resize(cols, rows); } catch { return; }
  };
  const onData = (chunk: string | Buffer) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const detachIdx = text.indexOf("\x1d");
    if (detachIdx >= 0) {
      const before = text.slice(0, detachIdx);
      if (before && interactive) void conn.raw(before).catch(() => {});
      finish();
      return;
    }
    if (!interactive) return;
    void conn.raw(text).catch(() => {});
  };
  const onSignal = () => finish();
  process.stderr.write(`[Infinite] Attached to ${clean(session.title)} (${session.id.slice(0, 8)}). Press Ctrl+] to return to Infinite.\r\n`);
  process.stdin.setRawMode?.(true);
  process.stdin.setEncoding("utf8");
  process.stdin.resume();
  process.stdin.on("data", onData);
  process.stdout.on("resize", sendSize);
  process.once("SIGINT", onSignal);
  process.once("SIGHUP", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    let claimed = false;
    for await (const page of conn.pages()) {
      if (abort.signal.aborted) break;
      if (page.snapshot?.ansi) {
        const rendered = filter(page.snapshot.ansi);
        if (rendered) process.stdout.write(rendered);
      }
      for (const event of page.events ?? []) {
        if (event.type === "output" && typeof event.data?.text === "string") {
          const rendered = filter(event.data.text);
          if (rendered) process.stdout.write(rendered);
        }
      }
      if (!claimed && page.state) {
        claimed = true;
        if (canControl && page.state.status === "running") {
          try {
            await conn.control("claim", false);
            interactive = true;
            sendSize();
            renewal = setInterval(() => {
              if (!interactive || abort.signal.aborted) return;
              void conn.control("renew").catch(() => { interactive = false; });
            }, 10000);
            renewal.unref();
          } catch (error) {
            interactive = false;
            const message = error instanceof TerminalControlError ? error.message : "Monitoring session; press Ctrl+] to return.";
            process.stderr.write(`\r\n[Infinite] ${message}\r\n`);
          }
        }
      }
      if (page.state && (page.state.status === "exited" || page.state.status === "unavailable")) {
        process.stderr.write(`\r\n[Infinite] Session ${page.state.status}. Returning to Infinite.\r\n`);
        break;
      }
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      const message = error instanceof Error ? error.message : "Terminal connection closed.";
      process.stderr.write(`\r\n[Infinite] ${clean(message)}\r\n`);
    }
  } finally {
    clearInterval(renewal);
    process.off("SIGINT", onSignal);
    process.off("SIGHUP", onSignal);
    process.off("SIGTERM", onSignal);
    process.stdin.off("data", onData);
    process.stdout.off("resize", sendSize);
    process.stdin.setRawMode?.(false);
    process.stdin.pause();
    if (canControl && conn.lease) {
      await conn.control("release").catch(() => {});
    }
    conn.close();
  }
}

export async function launchWorkbench(options: LaunchWorkbenchOptions): Promise<WorkbenchRunResult> {
  const { api, config, configPath } = options;
  const workbenchApi = adaptClientApiToWorkbenchApi(api);
  const [me, groups] = await Promise.all([
    api.json<MeResponse>("/me").catch(() => null),
    api.json<ProjectGroupList>("/project-groups").catch(() => null),
  ]);
  const role = normalizeRole(me?.role);
  const projects = toProjectGroupSummaries(groups, me);
  let activeProjectId = resolveBoundProjectForCwd(config, configPath, projects, options.cwd);
  if (typeof options.projectFlag === "string" && options.projectFlag.trim()) {
    const matched = matchRequestedProject(projects, options.projectFlag.trim());
    if (!matched && projects.length > 0) {
      throw new Error(`Unknown project ID: ${options.projectFlag.trim()}`);
    }
    activeProjectId = matched ?? options.projectFlag.trim();
  }
  const hostLabel = clean(me?.machine?.label || new URL(config.origin).hostname);
  const resolvedTransport = resolveClientTransport(api, config);
  const transport = resolvedTransport.transport;
  const tui = options.runWorkbenchFn ? null : await import("@infinite/tui");
  const fallbackPreview = tui ? tui.createStreamXtermPreviewSource(workbenchApi) : undefined;
  const previewSource = fallbackPreview
    ? createMonitorPreviewSource(transport, fallbackPreview, Boolean(me?.terminal?.duplex ?? true))
    : undefined;
  const sessionProjectCache = new Map<string, string>();
  const draftStoreFactory = (scopeKey: string) => {
    const isSession = scopeKey.startsWith("session:");
    const sessionId = isSession ? scopeKey.slice("session:".length) : scopeKey;
    const projectId = (isSession ? sessionProjectCache.get(sessionId) : undefined) ?? activeProjectId ?? config.projectId ?? "workbench";
    return localDraftStore(configPath, { origin: config.origin, token: config.token, sessionId, projectId }, () => {});
  };
  const onPtyHandoff = async (request: PtyHandoffRequest) => {
    const session = await api.json<Session>(`/sessions/${encodeURIComponent(request.sessionId)}`);
    if (session.projectId) sessionProjectCache.set(session.id, session.projectId);
    const nativeUi = session.runtime?.nativeUi;
    const wantLocalUi = request.reason === "local-ui" || (Boolean(nativeUi) && request.reason === "attach");
    if (wantLocalUi && (nativeUi === "codex" || nativeUi === "opencode")) {
      if (role !== "owner") throw new Error("Pair an owner device to open the local native UI.");
      const direct = requireDirect(transport);
      const previousExitCode = process.exitCode;
      try {
        if (nativeUi === "codex") await attachNativeCodex(direct, session, false);
        else await attachNativeOpenCode(direct, session, false);
      } finally {
        process.exitCode = previousExitCode;
      }
      return;
    }
    await runInteractivePtyHandoff(transport, role, session);
  };
  const onTeamPull = async (teamId: string): Promise<string> => {
    const team = await api.json<{ status?: string; branch?: string }>(`/teams/${encodeURIComponent(teamId)}`);
    if (team.status !== "ready-for-review") {
      return `Team ${teamId.slice(0, 8)} status is ${clean(team.status ?? "unknown")}; not ready to pull.`;
    }
    const branch = team.branch ? ` (${clean(team.branch)})` : "";
    return `Team ${teamId.slice(0, 8)} is ready${branch}. Run: infinite team pull ${teamId}`;
  };
  const runnerOptions: RunWorkbenchOptions = {
    api: workbenchApi,
    initialWorkspace: options.initialWorkspace ?? "board",
    ...(options.initialDeepView ? { initialDeepView: options.initialDeepView } : {}),
    role,
    promptAnswersEnabled: role === "owner" || role === "controller",
    activeProjectId,
    projects,
    hostLabel,
    mouse: options.mouse ?? true,
    env: options.env ?? process.env,
    draftStoreFactory,
    teamBriefs,
    readSwarm: swarmReader(api),
    onPtyHandoff,
    onTeamPull,
    ...(previewSource ? { previewSource } : {}),
  };
  const runner = options.runWorkbenchFn ?? tui!.runWorkbench;
  try {
    return await runner(runnerOptions);
  } finally {
    if (resolvedTransport.owned && transport.kind === "relay") {
      transport.remote.close();
    }
  }
}

function loadPairedConfig(configPath: string): ClientConfig {
  if (process.platform !== "win32" && (statSync(configPath).mode & 0o077)) {
    throw new Error(`Client credentials must be private: chmod 600 ${configPath}`);
  }
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  if (typeof parsed.token !== "string" || !/^[\x21-\x7e]{32,200}$/.test(parsed.token)) {
    throw new Error("Invalid device key in client configuration");
  }
  if (typeof parsed.origin !== "string") {
    throw new Error("Invalid host origin in client configuration");
  }
  const relay = parsed.relay && typeof parsed.relay === "object" && !Array.isArray(parsed.relay)
    ? parsed.relay as { machineId?: unknown }
    : undefined;
  const origin = originOf(parsed.origin, Boolean(relay));
  const projectId = typeof parsed.projectId === "string" ? parsed.projectId : undefined;
  if (relay && typeof relay.machineId === "string") {
    const rawAccess = parsed.access && typeof parsed.access === "object" && !Array.isArray(parsed.access)
      ? parsed.access as { clientId?: unknown; clientSecret?: unknown }
      : undefined;
    const access = rawAccess && typeof rawAccess.clientId === "string" && typeof rawAccess.clientSecret === "string"
      ? { clientId: rawAccess.clientId, clientSecret: rawAccess.clientSecret }
      : undefined;
    return {
      origin,
      token: parsed.token,
      relay: { machineId: relay.machineId },
      ...(access ? { access } : {}),
      ...(projectId ? { projectId } : {}),
    };
  }
  return {
    origin,
    token: parsed.token,
    ...(projectId ? { projectId } : {}),
  };
}

export async function handleBareTtyEntry(argv: readonly string[], deps: BareTtyDeps = {}): Promise<boolean> {
  if (argv.length > 0) return false;
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const env = deps.env ?? process.env;
  if (!shouldUseNativeTui({ stdin, stdout, env })) return false;
  const configPath = resolve(deps.configPath ?? env.INFINITE_CLIENT_CONFIG ?? join(homedir(), ".config/infinite/client.json"));
  if (!existsSync(configPath)) {
    stdout.write(`${formatUnpairedTtyHint(configPath)}\n`);
    return true;
  }
  let relayApi: ReturnType<typeof createClientApi> | undefined;
  try {
    const config = loadPairedConfig(configPath);
    relayApi = createClientApi(config);
    const launcher = deps.launch ?? launchWorkbench;
    await launcher({ api: relayApi, config, configPath, initialWorkspace: "board", env });
  } catch (error) {
    stderr.write(`[Infinite] ${error instanceof Error ? error.message : "Client operation failed"}\n`);
    process.exitCode = 1;
  } finally {
    if (relayApi?.transport.kind === "relay") relayApi.transport.remote.close();
  }
  return true;
}

export function parseOpenTarget(positional: readonly string[], options: CliOptions = {}): OpenTarget {
  if (positional.length === 0) return { workspace: "board" };
  const [first, second, ...rest] = positional;
  if (!first) return { workspace: "board" };
  if (WORKSPACES.has(first as WorkspaceId) && !second) {
    return { workspace: first as WorkspaceId };
  }
  if ((first === "team" || first === "mission" || first === "session") && second && rest.length === 0) {
    if (first === "team") {
      return { workspace: "board", deepView: { kind: "team", teamId: second, tab: options["--logs"] ? "live" : "board" } };
    }
    if (first === "mission") {
      return { workspace: "board", deepView: { kind: "mission", missionId: second } };
    }
    return { workspace: "sessions", deepView: { kind: "session", sessionId: second, tab: "chat" } };
  }
  throw new Error("Usage: infinite open [board|decisions|swarm|sessions|system | team ID | mission ID | session ID] [--project ID] [--no-mouse]");
}

export function formatDecisionsPlain(queue: DecisionQueueSnapshot): string[] {
  if (!queue.decisions.length) return ["No open decisions."];
  return queue.decisions.map(item => {
    const label = item.kind === "session" ? clean(item.prompt.title) : clean(item.decision.question);
    return `${item.kind.padEnd(7)}  ${clean(item.origin.id).slice(0, 12)}  ${clean(item.origin.title)}  · ${label}`;
  });
}

export function formatSwarmPlain(board: BoardSnapshot): string[] {
  const active = board.items.filter(item => item.column !== "ended");
  if (!active.length) return ["No active swarm units."];
  return active.map(item =>
    `${item.column.padEnd(11)}  ${item.kind.padEnd(7)}  ${clean(item.id).slice(0, 12)}  ${clean(item.projectName)}  · ${clean(item.title)} (${clean(item.status)})`,
  );
}

export async function handleTuiClientCommand(
  command: "tui" | "decisions" | "swarm" | "open",
  positional: readonly string[],
  options: CliOptions,
  config: ClientConfig,
  api: ClientApi,
  configPath: string,
  gate?: TuiRuntimeGateOptions,
  runWorkbenchFn?: (options: RunWorkbenchOptions) => Promise<WorkbenchRunResult>,
): Promise<boolean> {
  const json = Boolean(options["--json"]);
  const interactive = shouldUseNativeTui({ ...gate, json });
  if (command === "tui") {
    if (positional.length > 0) throw new Error("Usage: infinite tui [--project ID] [--json] [--no-mouse]");
    if (interactive) {
      await launchWorkbench({
        api,
        config,
        configPath,
        initialWorkspace: "board",
        projectFlag: options["--project"],
        mouse: !options["--no-mouse"],
        runWorkbenchFn,
      });
      return true;
    }
    const [board, queue, sessionsRes, groups] = await Promise.all([
      api.json<BoardSnapshot>("/board"),
      api.json<DecisionQueueSnapshot>("/decision-queue"),
      api.json<{ sessions?: { projectId?: string }[] }>("/sessions").catch(() => ({ sessions: [] })),
      api.json<ProjectGroupList>("/project-groups").catch(() => null),
    ]);
    const requestedProject = typeof options["--project"] === "string" && options["--project"].trim()
      ? options["--project"].trim()
      : undefined;
    const projectIds = new Set<string>();
    if (requestedProject) {
      projectIds.add(requestedProject);
      for (const group of groups?.groups ?? []) {
        const repos = group.repos.flatMap(repo => [repo.projectId, ...repo.checkouts.map(c => c.projectId)]);
        if (group.id === requestedProject || repos.includes(requestedProject)) {
          projectIds.add(group.id);
          for (const repoId of repos) projectIds.add(repoId);
        }
      }
    }
    const boardItems = requestedProject
      ? board.items.filter(item => projectIds.has(item.groupId))
      : board.items;
    const decisions = requestedProject
      ? queue.decisions.filter(item => Boolean(item.origin.projectId && projectIds.has(item.origin.projectId)))
      : queue.decisions;
    const allSessions = Array.isArray(sessionsRes?.sessions) ? sessionsRes.sessions : [];
    const sessions = requestedProject
      ? allSessions.filter(item => Boolean(item?.projectId && projectIds.has(item.projectId)))
      : allSessions;
    console.log(JSON.stringify({
      workspace: "board",
      ...(requestedProject ? { projectId: requestedProject } : {}),
      board: { items: boardItems },
      decisions,
      sessions,
    }, null, 2));
    return true;
  }
  if (command === "decisions") {
    if (positional.length > 0) throw new Error("Usage: infinite decisions [--project ID] [--json] [--no-mouse]");
    if (interactive) {
      await launchWorkbench({
        api,
        config,
        configPath,
        initialWorkspace: "decisions",
        projectFlag: options["--project"],
        mouse: !options["--no-mouse"],
        runWorkbenchFn,
      });
      return true;
    }
    const queue = await api.json<DecisionQueueSnapshot>("/decision-queue");
    if (json) console.log(JSON.stringify(queue, null, 2));
    else for (const line of formatDecisionsPlain(queue)) console.log(line);
    return true;
  }
  if (command === "swarm") {
    if (positional.length > 0) throw new Error("Usage: infinite swarm [--project ID] [--json] [--no-mouse]");
    if (interactive) {
      await launchWorkbench({
        api,
        config,
        configPath,
        initialWorkspace: "swarm",
        projectFlag: options["--project"],
        mouse: !options["--no-mouse"],
        runWorkbenchFn,
      });
      return true;
    }
    const board = await api.json<BoardSnapshot>("/board");
    if (json) console.log(JSON.stringify(board, null, 2));
    else for (const line of formatSwarmPlain(board)) console.log(line);
    return true;
  }
  const target = parseOpenTarget(positional, options);
  if (!interactive) {
    throw new Error("infinite open requires an interactive terminal (and INFINITE_LEGACY_TUI must not be 1).");
  }
  await launchWorkbench({
    api,
    config,
    configPath,
    initialWorkspace: target.workspace,
    ...(target.deepView ? { initialDeepView: target.deepView } : {}),
    projectFlag: options["--project"],
    mouse: !options["--no-mouse"],
    runWorkbenchFn,
  });
  return true;
}

export async function tryLaunchBoardTui(
  api: ClientApi,
  config: ClientConfig,
  configPath: string,
  options: CliOptions,
  runtimeOverride: boolean,
): Promise<boolean> {
  if (!shouldUseNativeTui({ json: Boolean(options["--json"]), runtimeOverride })) return false;
  await launchWorkbench({
    api,
    config,
    configPath,
    initialWorkspace: "board",
    projectFlag: options["--project"],
    mouse: !options["--no-mouse"],
  });
  return true;
}

export async function tryLaunchTeamWatchTui(
  api: ClientApi,
  config: ClientConfig,
  configPath: string,
  teamId: string,
  options: CliOptions,
): Promise<boolean> {
  if (!shouldUseNativeTui({ json: Boolean(options["--json"]) })) return false;
  await launchWorkbench({
    api,
    config,
    configPath,
    initialWorkspace: "board",
    initialDeepView: { kind: "team", teamId, tab: options["--logs"] ? "live" : "board" },
    projectFlag: options["--project"],
    mouse: !options["--no-mouse"],
  });
  return true;
}

export async function tryLaunchMissionWatchTui(
  api: { json: ClientApi["json"]; request?: ClientApi["request"] },
  config: ClientConfig | undefined,
  configPath: string | undefined,
  missionId: string,
  options: {
    json?: boolean;
    tty?: boolean;
    interactive?: boolean;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    once?: boolean;
    initialState?: unknown;
    onFrame?: unknown;
    noMouse?: boolean;
  },
): Promise<boolean> {
  const runtimeOverride = Boolean(
    options.onFrame
    || options.once
    || options.signal
    || options.tty !== undefined
    || options.interactive !== undefined
    || options.initialState
    || options.pollIntervalMs !== undefined,
  );
  if (!config || !configPath || !shouldUseNativeTui({ json: Boolean(options.json), runtimeOverride })) return false;
  const fullApi: ClientApi = typeof api.request === "function" ? (api as ClientApi) : createClientApi(config);
  await launchWorkbench({
    api: fullApi,
    config,
    configPath,
    initialWorkspace: "board",
    initialDeepView: { kind: "mission", missionId },
    mouse: !options.noMouse,
  });
  return true;
}
