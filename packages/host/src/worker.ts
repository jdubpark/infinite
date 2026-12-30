import { WorkerProviderTelemetry } from "./worker-provider-telemetry.js";
import { stopHandoffProcesses } from "./handoff-processes.js";
import { handoffEnvelopeSchema, handoffObjective } from "./handoff-types.js";
import { cleanTeamCheckpoint } from "./team-workspace.js";
import { createServer } from "node:net";
import { chmodSync, realpathSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IPty } from "node-pty";
import { HeadlessProcessRuntime, type HeadlessExit } from "./headless-runtime.js";
import {
  applyLifecycle, applySignal, blockDestructive, claudeAgent, correlates, describeNow, detectPrompt, dropsPrompt,
  initialAttention, isIdleScreen, mapClaudeHook, mapCodexHook, mapCodexNotify, mapCodexOsc, mapCodexOsc777,
  mergeHookIntoPrompt, mergeScreenIntoPrompt, recoveryTurnEnd, screenDecision, type AnswerResult, type Attention,
  type Prompt, type Signal, type SignalData, type SignalEvent,
} from "@infinite/attention";
import { Journal, writeSealed } from "./vault.js";
import { ensureSocketDir, socketPath } from "./ipc.js";
import { startHookServer, HookPayloadError, type HookAnswer, type HookReply, type HookRoute } from "./hooks.js";
import { readEntryRun } from "./team-search-visibility.js";
import { EvidenceReader } from "./evidence/reader.js";
import { evidenceDatabasePath } from "./evidence/store.js";
import { BLACKBOARD_READ_VERSION } from "./evidence/blackboard.js";
import { createEntryRoute, ENTRY_REFUSALS } from "./team-entry-route.js";
import { sessionCredentials } from "./evidence/secret-scan.js";
import { TEAM_ROLE_VALUES } from "./team-role.js";
import type { TeamAssignment } from "./team-types.js";
import { createTeamReportRoute, recordMissionReport } from "./worker-team-report.js";
import { workerReadReportGuard } from "./team-read-pool.js";
import { agentAcceptOption, oneShotRejectOption, permissionEvidenceHash, oneShotPermissionOption } from "./team-permissions.js";
import { SESSION_PERMISSION_ACTOR_LABEL, isRequesterNotice, permissionChoices, rejectTakesText } from "./permission-session-requests.js";
import type { TranscriptMessage } from "./transcript.js";
import { TranscriptWatch, closesTurn } from "./transcript-watch.js";
import { drainLaunch, runFinalDrain } from "./final-drain.js";
import { buildLaunch, headlessResumeProfile, localWorkerEnvironment } from "./launch.js";
import { channelToken } from "./permission-headless.js";
import { claudeTurnSignals, HeadlessChannelWorker } from "./permission-headless-worker.js";
import { SpritePty, type SpriteExit } from "./sprites/member-pty.js";
import { lookupExistingReceipt, spriteKeyEcho, SpriteInputs, type StoredReceipt } from "./sprites/worker-input.js";
import { attachSprite, restoreSprite } from "./sprites/worker-recording.js";
import { spriteArgv } from "./sprites/member-spec.js";
import { DEFAULT_TERMINAL_SIZE, isPtyTerminalSize, TERMINAL_SIZE_INDEX_FILE, TerminalBarrier, TerminalSizeIndex } from "./terminal-size.js";
import { ptyTails } from "./pty-tail.js";
import { describePtySpawnError } from "./pty-preflight.js";
import { sameRevision, staleRevision, withPromptRevision } from "./prompt-revision.js";
import { readIndexedEvents, SignalIndex } from "./signal-index.js";
import { CODEX_ENVIRONMENT_STATE_FILE, nativeCodexObserverArgs, prepareCodexWorkerExecution, startNativeCodex } from "./native-codex.js";
import { startNativeOpenCode, validateNativeOpenCodeArgs } from "./native-opencode.js";
import { removeOpenCodeMemberConfig, type OpenCodeMemberBootstrap } from "./opencode-isolation.js";
import { createExecutorTunnel, type ExecutorTunnel } from "./executor-tunnel.js";
import { assertAntigravityMissionHome } from "./antigravity-mission-home.js";
import { workerLifecycle, type WorkerLifecycleStatus } from "./state-machine.js";
import { createHybridWorkspace } from "./hybrid-workspace.js";
import { WorkerLimitWatch, WorkerScreenActivity } from "./worker-screen-activity.js";
import {
  normalizeWorkerControlRequest, resolveBootstrapExecutionIdentity, sessionRuntimeSchema, teamAnswerWorkerRequestSchema,
  workerControlRequestSchema, workerWorkspaceExportRequestSchema, type ControlActor, type ControlLease, type Event,
  type InputControl, type Receipt, type TerminalSnapshot, type WorkerRequest, type WorkerState,
} from "./types.js";

let bootstrap = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  bootstrap += chunk;
  if (bootstrap.length > 256 * 1024) throw new Error("Invalid bootstrap");
}
const config = JSON.parse(bootstrap) as OpenCodeMemberBootstrap;
if (config.openCodeMemberEnv) process.once("exit", () => removeOpenCodeMemberConfig(config.openCodeMemberEnv));
bootstrap = "";
const { session, profile, stateDir, runDir, socketDir } = config; const executionIdentity = resolveBootstrapExecutionIdentity(config);
const workerSocket = socketPath({ runDir, socketDir: ensureSocketDir(socketDir ?? runDir, socketDir !== undefined ? "socketDir" : "runDir") }, session.id);
const provider = session.provider;
const key = Buffer.from(config.key, "base64");
config.key = "";
const dir = join(stateDir, "sessions", session.id);
let signalIndex: SignalIndex | undefined;
const journal = new Journal(join(dir, "events"), key, session.id, { onAppend: (event, meta) => { signalIndex?.observe(event, meta); } });
const sizeIndex = new TerminalSizeIndex(join(dir, TERMINAL_SIZE_INDEX_FILE), key, session.id);
const structured = session.runtime?.transport === "headless" ? session.runtime : undefined;
async function ensureTerminal() {
  type CommonJS<T> = Partial<T> & { default?: T };
  const require = createRequire(import.meta.url);
  const xtermMod: CommonJS<typeof import("@xterm/headless")> = require("@xterm/headless");
  const ptyMod: CommonJS<typeof import("node-pty")> = require("node-pty");
  const Terminal = xtermMod.Terminal ?? xtermMod.default?.Terminal;
  const spawn = ptyMod.spawn ?? ptyMod.default?.spawn;
  if (typeof Terminal !== "function" || typeof spawn !== "function") throw new Error("Missing terminal or PTY implementation");
  const { TerminalSnapshots } = await import("./terminal-snapshot.js");
  const terminal = new Terminal({ ...DEFAULT_TERMINAL_SIZE, scrollback: 5000, allowProposedApi: true });
  return { terminal, snapshots: new TerminalSnapshots(terminal), spawn };
}
const display = structured ? undefined : await ensureTerminal();
const terminal = display?.terminal;
if (!display && (journal.seq || config.sprite || session.workspace || !sessionRuntimeSchema.safeParse(structured).success))
  throw new Error("A headless session requires a new journal and a direct process");
const recovery = display ? await restoreSprite(config, dir, journal, display.terminal, display.snapshots, requestDigest) : undefined;
let spriteJournalSeq = recovery?.boundary ?? 0;
signalIndex = new SignalIndex(dir, key, session.id, journal.seq);
type AnswerRequest = Extract<WorkerRequest, { op: "answer" }>;
type TeamAnswerRequest = Extract<WorkerRequest, { op: "team-answer" }>;
type TeamPermissionExpansionRequest = Extract<WorkerRequest, { op: "team-permission-expand" }>;
type SessionPermissionAnswerRequest = Extract<WorkerRequest, { op: "session-permission-answer" }>;
type DeliveryRequest = Extract<WorkerRequest, { op: "input" | "raw" | "key" | "stop" }>;
const inputs = recovery?.inputs ?? new SpriteInputs();
const receipts = inputs.receipts;
const invalidatedTeamPermissionDecisions = new Set<string>();
const invalidatedSessionPermissionDecisions = new Set<string>();
const publicReceipt = ({ digest: _digest, ...receipt }: StoredReceipt) => receipt;
const initial = recovery?.state.attention ?? initialAttention(new Date().toISOString(), Boolean(config.prompt));
let attention: Attention = withPromptRevision({ ...initial, now: describeNow(initial, provider) });
let state: WorkerState & { status: WorkerLifecycleStatus } = recovery?.state ?? {
  status: "starting", seq: 0, screen: "", attention,
  control: null,
  capabilities: terminal ? { terminalSnapshot: 1, inputControl: 1 } : { inputControl: 1, headlessStream: 1 },
  ...(terminal ? { terminalSize: { cols: terminal.cols, rows: terminal.rows } } : {}),
  runtime: session.runtime ?? { id: randomUUID(), location: "local", transport: "pty" },
  ...(session.resumeNativeSession ? { nativeSession: session.resumeNativeSession } : {}),
  ...(session.workspace ? { execution: { location: "laptop", state: "connecting", cloudReady: false } as const } : {}),
};
let child: IPty | SpritePty | undefined;
let stream: HeadlessProcessRuntime | undefined;
let streamStopped = false;
let spriteOfflineAt = session.runtime?.transport === "sprite" ? Date.now() : undefined;
let resumingSprite = Boolean(recovery);
let haltRequested = Boolean(recovery?.state.spriteHaltRequested || inputs.hasStop());
let haltDetachTimer: NodeJS.Timeout | undefined;
let native: Awaited<ReturnType<typeof startNativeCodex>> | Awaited<ReturnType<typeof startNativeOpenCode>> | undefined;
let nativeRestartHold = false, heldExit: { pty: NonNullable<typeof child>; exitCode: number } | undefined, flushHeldExit: (() => void) | undefined;
let executor: ExecutorTunnel | undefined;
let hybrid: Awaited<ReturnType<typeof createHybridWorkspace>> | undefined;
terminal?.onData((data) => {
  if (state.status === "running") child?.write(data);
});
let oscScreenCheckPending = false;
const recordCodexOsc = (signals: Signal[]) => {
  let check = false;
  for (const signal of signals) {
    if (signal.kind === "turn-end" && attention.state === "turn-finished") continue;
    record(signal, "osc");
    if (signal.kind === "notice" && (signal.type === "osc_approval" || signal.type === "osc_question")) check = true;
  }
  if (!check || oscScreenCheckPending) return;
  oscScreenCheckPending = true;
  terminal?.write("", () => { oscScreenCheckPending = false; checkScreen(); });
};
for (const [code, map] of [[9, mapCodexOsc], [777, mapCodexOsc777]] as const) {
  terminal?.parser.registerOscHandler(code, (data) => {
    if (provider === "codex" && state.status === "running") try { recordCodexOsc(map(data)); } catch {}
    return false;
  });
}
let pending = "";
let flushTimer: ReturnType<typeof setTimeout> | undefined;
const terminalBarrier = new TerminalBarrier();
let lastPersistedCoverage = 0;
const writeStatus = () => {
  const covered = sizeIndex.coveredSeq(journal.seq);
  if (covered !== undefined) lastPersistedCoverage = covered;
  writeSealed(join(dir, "status.sealed"), key, `${session.id}:status`, {
    ...state,
    ...(config.sprite ? { spriteJournalSeq } : {}),
    ...(covered !== undefined ? { sizeIndexCoveredSeq: covered } : {}),
    screen: "",
    seq: journal.seq,
    workerPid: process.pid, socketPath: workerSocket, ...(config.permissionChannel?.socket ? { permissionSocketPath: config.permissionChannel.socket } : {}),
  });
};
function persist() {
  try { writeStatus(); } catch (error) { if (structured) recordingFailure(); throw error; }
}
function append(type: Event["type"], data: Event["data"]): Event {
  return appendAll(type, [data])[0];
}
function appendAll(type: Event["type"], items: readonly Event["data"][]): Event[] {
  try { return journal.appendAll(type, items); } catch (error) { recordingFailure(); throw error; }
}
function flush() {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  const startSeq = journal.seq;
  const flushedBytes = pending.length;
  const chunks: Event["data"][] = [];
  for (let at = 0; at < pending.length;) {
    let end = at + 8192;
    if (structured && end < pending.length && /[\uD800-\uDBFF]/.test(pending[end - 1])) end--;
    chunks.push({ text: pending.slice(at, end) });
    at = end;
  }
  pending = "";
  appendAll("output", chunks);
  if (journal.seq - startSeq >= 32 || flushedBytes >= 64 * 1024) signalIndex?.checkpoint(journal.seq);
  const covered = sizeIndex.coveredSeq(journal.seq);
  if (covered !== undefined && covered - lastPersistedCoverage >= 256) persist();
}

function withTerminalBarrier<T>(fn: () => T, beforeDrain?: () => void, refused?: () => void): Promise<T> {
  if (state.status === "recording-error") return Promise.reject(new Error("Recording failed"));
  if (!terminal) throw new Refusal("unsupported");
  return terminalBarrier.run(flush, done => terminal.write("", done), () => {
    if ((state as WorkerState).status === "recording-error") throw new Error("Recording failed during snapshot");
    return fn();
  }, beforeDrain, refused);
}

async function snapshot(): Promise<TerminalSnapshot> {
  if (!terminal || !display || state.status === "recording-error") throw new Refusal("snapshot-unavailable");
  try {
    return await withTerminalBarrier(() => ({
      ansi: display.snapshots.capture(), seq: journal.seq, cols: terminal.cols, rows: terminal.rows, capturedAt: new Date().toISOString(),
    }));
  } catch { throw new Refusal("snapshot-unavailable"); }
}
function publish(next: Attention) {
  const now = describeNow(next, provider);
  attention = withPromptRevision(next.state === "needs-you" && next.prompt && provider === "codex"
    ? { ...next, now, prompt: { ...next.prompt, ownerOnly: true } } : { ...next, now });
  state = { ...state, attention };
}
function recordingFailure() {
  if (state.status === "recording-error") return;
  state = { ...state, status: workerLifecycle.transition(state.status, "recording-error") };
  publish(applyLifecycle(attention, "recording-error", new Date().toISOString()));
  if (structured) {
    void stream?.stop(0);
    try { writeStatus(); } catch {}
    return;
  }
  try {
    if (!resumingSprite) child?.kill("SIGSTOP");
    native?.suspend();
  } catch {
  }
}
function screen() {
  if (!terminal) return "";
  const buffer = terminal.buffer.active;
  const lines = [];
  for (let i = buffer.baseY; i < buffer.baseY + terminal.rows; i++)
    lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
  return lines.join("\n").trimEnd();
}
const screenPrompt = () => detectPrompt(screen().split("\n"), provider);
const hashOf = (text: string) =>
  createHash("sha256").update(text).digest("hex");

function record(
  signal: Signal,
  source: SignalData["source"],
  agent?: { id: string; type: string },
): SignalEvent {
  const open = attention.prompt;
  if (open && dropsPrompt(attention, signal))
    record({ kind: "prompt-closed", promptId: open.id, reason: "resolved" }, source);
  const data = { ...signal, source, provider, ...(agent ? { agent } : {}) } as SignalData;
  const event = append("signal", data as unknown as Record<string, unknown>) as unknown as SignalEvent;
  publish(applySignal(attention, event));
  if (terminal && signal.kind === "turn-end") screenActivity.markTurnEnd(screen().split("\n"), provider, Date.parse(event.at));
  if (recoveryTurnEnd(data) || (signal.kind === "notice" && signal.type === "quota_auto_resume_fired")) limitTracker.reset();
  return event;
}

function hookPromptWhileOpen(
  open: Prompt,
  hook: Prompt,
  agent?: { id: string; type: string },
) {
  const mismatch = () =>
    record(
      {
        kind: "notice",
        type: "prompt-mismatch",
        message: (hook.detail ?? hook.title).slice(0, 500),
        title: hook.tool?.name,
      },
      "hook",
      agent,
    );
  if (answering === open.id) return mismatch();
  const onScreen = open.hash !== undefined ? screenPrompt() : null;
  if (onScreen && hashOf(onScreen.fingerprint) === open.hash) {
    if (correlates(hook, onScreen) && attention.state === "needs-you")
      publish({
        ...attention,
        prompt: mergeHookIntoPrompt(open, hook, onScreen),
      });
    else mismatch();
    return;
  }
  record(
    { kind: "prompt-closed", promptId: open.id, reason: "superseded" },
    "hook",
  );
  record({ kind: "prompt-open", prompt: hook }, "hook", agent);
}

function blockShown(open: Prompt) {
  if (open.hash === undefined) return false;
  const current = screenPrompt();
  return current !== null && hashOf(current.fingerprint) === open.hash;
}

let drainOpen = false;
let teamReportReceipt = recovery?.report;
const teamReports = createTeamReportRoute(config, key, {
  running: () => state.status === "running",
  receipt: () => teamReportReceipt,
  readRefusal: workerReadReportGuard(stateDir, key, session.team, session.id),
  record: (report, receipt) => { append("team-report", report); teamReportReceipt = receipt; },
});
const issuedCredentials = new Set<string>();
let evidenceReader: EvidenceReader | undefined;
const entryRoute = session.team?.entryTools
  ? createEntryRoute({
      team: session.team,
      readRun: () => readEntryRun(stateDir, key, session.team!, session.id),
      history: recovery?.entries,
      own: () => ({ token: hookToken, url: hookServer?.url ?? "", credentials: [...issuedCredentials] }),
      reader: () => {
        evidenceReader ??= new EvidenceReader({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key, modules: { blackboard: BLACKBOARD_READ_VERSION } });
        return evidenceReader;
      },
      running: () => state.status === "running",
      reported: () => teamReportReceipt !== undefined,
      append: (type, data) => { append(type, data); },
    })
  : undefined;
const transcriptWatch = new TranscriptWatch({
  provider,
  restored: recovery?.telemetry,
  requestedModel: session.teamModelProfile?.model,
  onUsage: record => { append("usage", { ...record }); },
});
const MESSAGE_FIELDS = new Set(["id", "role", "text", "toolName", "ts"]);
function recordMessages(messages: readonly TranscriptMessage[]) {
  if (!messages.length) return;
  appendAll("message", messages.map(message => Object.fromEntries(Object.entries(message).filter(([key, value]) => MESSAGE_FIELDS.has(key) && value !== undefined))));
  if (!structured && state.capabilities?.transcript !== 1) {
    state = { ...state, capabilities: { ...state.capabilities, transcript: 1 } };
    persist();
  }
}
function onTranscript(body: unknown): HookReply | void {
  const reply = transcriptWatch.post(body);
  if (!reply) return;
  recordMessages(reply.messages);
  return reply.secondaries ? { after: reply.after, secondaries: reply.secondaries } : { after: reply.after };
}
let handoffReceipt: string | undefined;
let handoffStopping = false;
let handoffInFlight = false;
async function onHook(route: HookRoute, body: unknown, run?: string): Promise<HookReply | HookAnswer | void> {
  if (route === "permission-check" || route === "permission-request") {
    if (!permissionChannel) throw new HookPayloadError(404);
    return route === "permission-check" ? permissionChannel.check(body, run) : permissionChannel.request(body, run);
  }
  if (route === "team-entry") {
    if (!entryRoute) throw new HookPayloadError(403, ENTRY_REFUSALS["entry-tools-off"]);
    return entryRoute.handle(body);
  }
  if (route === "team-handoff") {
    const parsed = handoffEnvelopeSchema.safeParse(body);
    if (!parsed.success || !session.handoff?.policy) throw new HookPayloadError(400);
    if (parsed.data.sessionId !== session.id) throw new HookPayloadError(403);
    const digest = createHash("sha256").update(JSON.stringify(parsed.data)).digest("hex");
    if (handoffReceipt) { if (handoffReceipt !== digest) throw new HookPayloadError(409); return; }
    if (state.status !== "running" || handoffInFlight) throw new HookPayloadError(409);
    handoffInFlight = true;
    try {
      handoffObjective(session.handoff.policy, parsed.data.request);
      await cleanTeamCheckpoint(session.handoff.policy.path, parsed.data.request.checkpointHead, session.handoff.policy.commandPrefix);
      if (state.status !== "running") throw new HookPayloadError(409);
      append("team-handoff", parsed.data);
      handoffReceipt = digest;
    } catch { throw new HookPayloadError(409); }
    finally { handoffInFlight = false; }
    return;
  }
  if (route === "team-report") return teamReports(body);
  if (route === "mission-report") {
    teamReportReceipt = recordMissionReport(body, session.team, state.status === "running", teamReportReceipt, report => append("mission-report", report));
    return;
  }
  if (route === "drain") { const started = drainOpen || (session.runtime?.transport === "sprite" && state.status === "running") ? transcriptWatch.drainFinal() : undefined; return started ? { transcript: started } : undefined; }
  if (route === "transcript") return state.status === "running" || (drainOpen && state.status !== "recording-error") ? onTranscript(body) : undefined;
  if (state.status !== "running") return;
  if (route === "antigravity") return telemetry.antigravityHook(body);
  const signals = route === "claude" ? claudeTurnSignals(mapClaudeHook(body), () => permissionChannel?.takeContinue() === true) : route === "codex" ? mapCodexHook(body) : mapCodexNotify(body);
  const linkOnly = route === "codex-notify" && !config.attention.hooks.codex;
  const agent = route === "claude" ? claudeAgent(body) : undefined;
  const b = body as Record<string, unknown>;
  const event =
    typeof b.hook_event_name === "string"
      ? b.hook_event_name
      : typeof b.type === "string"
        ? b.type
        : route;
  const hookProvider = provider === "demo" ? "claude" : provider;
  const nativeId = !b.agent_id && (
    ((hookProvider === "claude" && route === "claude") || (hookProvider === "codex" && route === "codex")) &&
      typeof b.hook_event_name === "string"
      ? b.session_id
      : hookProvider === "codex" && route === "codex-notify" && b.type === "agent-turn-complete"
        ? b["thread-id"]
        : undefined
  );
  if (typeof nativeId === "string" && nativeId.length >= 1 && nativeId.length <= 200 &&
      !/[\x00-\x20\x7f]/.test(nativeId) && nativeId !== state.nativeSession?.id) {
    state = { ...state, nativeSession: { id: nativeId, source: "hook" } };
    persist();
  }
  const path = b.transcript_path;
  const transcriptPath = nativeId !== undefined && typeof path === "string" && path.startsWith("/") && path.endsWith(".jsonl") && path.length <= 4096 && !/[\x00-\x1f]/.test(path)
    ? path
    : undefined;
  const started = transcriptWatch.hook({
    subagent: b.agent_id !== undefined,
    turnEnd: closesTurn(signals, event),
    endOnly: linkOnly,
    sessionEnd: event === "SessionEnd",
    ...(transcriptPath !== undefined ? { transcript: { path: transcriptPath, provider: route === "claude" ? "claude" : "codex" } } : {}),
  });
  let reply: HookReply | void = started ? { transcript: started } : undefined;
  telemetry.ready(event, linkOnly);
  for (const signal of linkOnly ? [] : signals) {
    if (structured && (signal.kind === "prompt-open" || signal.kind === "prompt-closed")) continue;
    if (signal.kind === "prompt-closed") {
      const open = attention.prompt;
      if (!open || answering === open.id || blockShown(open)) continue;
      record({ ...signal, promptId: open.id }, "hook", agent);
      continue;
    }
    if (signal.kind === "prompt-open" && attention.prompt) {
      if (route === "claude" && event === "Notification") continue;
      hookPromptWhileOpen(attention.prompt, signal.prompt, agent);
      continue;
    }
    if (signal.kind === "provider-limit") limitTracker.fromHook(signal, agent);
    else record(signal, "hook", agent);
  }
  return reply;
}

const screenActivity = new WorkerScreenActivity(config.attention.idleAfterMs);
if (recovery) screenActivity.rebaseline(screen().split("\n"), provider);
const limitTracker = new WorkerLimitWatch(provider, config.attention.limitConfirmMs, (signal, source, agent) => record(signal, source, agent));
const telemetry = new WorkerProviderTelemetry({ session, restored: recovery?.telemetry, state: () => state, transcriptWatch, limitTracker, persist, append, record });
let missCount = 0;
let answering: number | undefined;
let answeringLease: string | undefined;

function checkScreen() {
  if (state.status !== "running" || spriteOfflineAt !== undefined || permissionChannel?.waiting()) return;
  try {
    const lines = screen().split("\n");
    const detected = detectPrompt(lines, provider);
    const nowMs = Date.now();
    const at = new Date(nowMs).toISOString();
    const activity = screenActivity.evaluate(attention, lines, provider, isIdleScreen(lines, provider), nowMs);
    if (activity.changed) publish(activity.attention);
    limitTracker.watch(lines, nowMs, activity.displayChanged);
    let decision = screenDecision(attention, detected, activity.idle, activity.freshOutput, at);
    const open = attention.prompt;
    const replaced =
      detected !== null &&
      open?.hash !== undefined &&
      open.options.length > 0 &&
      hashOf(detected.fingerprint) !== open.hash;
    if (open && (decision.kind === "close" || replaced) && answering !== open.id) {
      if (++missCount >= 2) {
        missCount = 0;
        record(
          {
            kind: "prompt-closed",
            promptId: open.id,
            reason: replaced ? "superseded" : "vanished",
          },
          "screen",
        );
        if (replaced)
          decision = screenDecision(attention, detected, activity.idle, activity.freshOutput, at);
      }
    } else missCount = 0;
    if (decision.kind === "merge" && open && !correlates(open, decision.merge)) {
      record(
        { kind: "prompt-closed", promptId: open.id, reason: "superseded" },
        "screen",
      );
      decision = screenDecision(attention, detected, activity.idle, activity.freshOutput, at);
    }
    switch (decision.kind) {
      case "open": {
        const { fingerprint, ...rest } = decision.open;
        record({ kind: "prompt-open", prompt: { ...rest, id: 0, hash: hashOf(fingerprint), destructive: blockDestructive(rest) } }, "screen");
        break;
      }
      case "merge":
        if (attention.state === "needs-you" && attention.prompt) {
          const merged = mergeScreenIntoPrompt(attention.prompt, decision.merge, hashOf(decision.merge.fingerprint));
          publish({ ...attention, prompt: merged });
          record({ kind: "notice", type: "prompt-merged", promptId: merged.id, title: merged.title, ...(merged.detail !== undefined ? { detail: merged.detail } : {}) }, "screen");
        }
        break;
      case "idle":
        if (!native) {
          screenActivity.clearSpinner();
          const same = attention.state === decision.idle;
          publish({ ...attention, spinnerOnlySince: undefined, prompt: undefined, lastTool: undefined, state: decision.idle, since: same ? attention.since : at, source: same ? attention.source : "screen" });
        }
        break;
      case "working":
        if (!native) publish({ ...attention, spinnerOnlySince: undefined, prompt: undefined, state: "working", since: at, source: "screen" });
        break;
      case "close":
      case "none":
        break;
    }
    if (describeNow(attention, provider) !== attention.now) publish(attention);
  } catch {
  }
}
if (terminal) setInterval(checkScreen, 1000).unref();

let serial: Promise<unknown> = Promise.resolve();
function serialize<T>(task: () => T | Promise<T>): Promise<T> {
  const run = serial.then(task);
  serial = run.catch(() => {});
  return run;
}

const CONTROL_TTL_MS = 30_000;
let controller: { actorId: string; lease: ControlLease } | null = null;
let controlChangeGeneration = 0;
function currentControl(): ControlLease | null {
  if (controller && controller.lease.expiresAt <= Date.now()) {
    controller = null;
    state = { ...state, control: null };
    persist();
  }
  return controller?.lease ?? null;
}
function validActor(actor: ControlActor | undefined): actor is ControlActor {
  return Boolean(actor && typeof actor.id === "string" && actor.id.length >= 1 && actor.id.length <= 128 &&
    typeof actor.label === "string" && actor.label.length >= 1 && actor.label.length <= 120 &&
    !/[\x00-\x1f\x7f]/.test(actor.id + actor.label));
}
function validateControl(request: InputControl) {
  if ((request.actor !== undefined && !validActor(request.actor)) ||
    (request.leaseId !== undefined && (typeof request.leaseId !== "string" || request.leaseId.length > 80)))
    throw new Error("Invalid session control");
}
function changeControl(rawRequest: Extract<WorkerRequest, { op: "control" }>): ControlLease | null {
  const normalized = normalizeWorkerControlRequest(rawRequest);
  if ((normalized.action === "renew" || normalized.action === "release") && normalized.leaseId === undefined && validActor(normalized.actor) && (normalized as { takeover?: unknown }).takeover === undefined) throw new Refusal("control-lost");
  const parsed = workerControlRequestSchema.safeParse(normalized); if (!parsed.success) throw new Error("Invalid session control"); const request = parsed.data;
  const active = currentControl();
  const owns = active && controller?.actorId === request.actor.id && active.id === request.leaseId;
  const reconnecting = active && controller?.actorId === request.actor.id && request.leaseId === undefined;
  if (request.action === "claim") {
    if (active && !owns && !reconnecting && !request.takeover) throw new Refusal("control-busy");
    if (!active || reconnecting || request.takeover) {
      controller = {
        actorId: request.actor.id,
        lease: { id: randomUUID(), label: request.actor.label, expiresAt: Date.now() + CONTROL_TTL_MS },
      };
      controlChangeGeneration++;
    } else controller!.lease.expiresAt = Date.now() + CONTROL_TTL_MS;
  } else {
    if (!owns) throw new Refusal("control-lost");
    if (request.action === "release") {
      controller = null;
      if (request.leaseId !== answeringLease) controlChangeGeneration++;
    } else controller!.lease.expiresAt = Date.now() + CONTROL_TTL_MS;
  }
  state = { ...state, control: controller?.lease ?? null };
  persist();
  return state.control!;
}
function checkControl(request: InputControl) {
  validateControl(request);
  const active = currentControl();
  if (request.leaseId !== undefined) {
    if (!request.actor || !active || active.id !== request.leaseId || controller?.actorId !== request.actor.id)
      throw new Refusal("control-lost");
  } else if (active) throw new Refusal("control-busy");
}
function refreshControl(request: InputControl) {
  if (currentControl() && controller && request.leaseId === controller.lease.id && request.actor?.id === controller.actorId)
    controller.lease.expiresAt = Date.now() + CONTROL_TTL_MS;
}
function requestDigest(request: DeliveryRequest | AnswerRequest | TeamAnswerRequest | TeamPermissionExpansionRequest | Event["data"]) {
  const { actor: _actor, leaseId: _leaseId, operationIdentity: _operationIdentity, ...raw } = request as Record<string, unknown>;
  const input = typeof raw.requestId === "string" ? { ...raw, requestId: raw.requestId.toLowerCase() } : raw;
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function inputWriter(pty: NonNullable<typeof child>, receipt: StoredReceipt, message?: string, replayable = true) {
  if (!(pty instanceof SpritePty)) return { delivery: undefined, write: (data: string) => pty.write(data), stop: () => pty.kill("SIGTERM") };
  const delivery = inputs.begin(receipt, append, message, pty.screenCursor);
  return {
    delivery,
    write: (data: string, final = true) => { if (data) pty.write(data, delivery.frame(final, replayable)); },
    stop: () => pty.kill("SIGTERM", delivery.frame(true)),
  };
}

type InputReply = Receipt | (() => Promise<Receipt>);
async function serializeInput(enqueue: () => InputReply | Promise<InputReply>) {
  const reply = await serialize(enqueue);
  return typeof reply === "function" ? reply() : reply;
}

function stopStream(graceMs?: number) {
  streamStopped = true;
  transcriptWatch.stopRequested();
  void stream?.stop(graceMs);
}

function armSpriteHalt(pty: SpritePty) {
  haltRequested = true;
  if (!state.spriteHaltRequested) {
    state = { ...state, spriteHaltRequested: true };
    persist();
  }
  pty.haltWatchdog();
  if (!haltDetachTimer) {
    const stopGraceMs = config.sprite?.watchdog?.stopGraceMs ?? 15_000;
    haltDetachTimer = setTimeout(() => {
      haltDetachTimer = undefined;
      if (state.status === "running" && child instanceof SpritePty) child.detachForHalt();
    }, stopGraceMs);
    haltDetachTimer.unref?.();
  }
}

function deliver(request: DeliveryRequest, generation?: number): InputReply {
  const reqId = request.requestId.toLowerCase();
  const digest = requestDigest(request);
  const previous = lookupExistingReceipt(receipts, request, digest, id => inputs.retryStop(id));
  if (previous) {
    if (request.op === "stop" && child instanceof SpritePty) armSpriteHalt(child);
    return publicReceipt(previous);
  }
  if (request.op === "stop" && child instanceof SpritePty && receipts.has(reqId)) armSpriteHalt(child);
  checkControl(request);
  if (handoffReceipt && request.op !== "stop") throw new Error("This session yielded to a team; further input is disabled");
  if (permissionChannel?.waiting() && request.op !== "stop") throw new Refusal("prompt-open");
  if (nativeRestartHold && request.op !== "stop") throw new Refusal("unsupported");
  const target = child ?? stream;
  if (state.status !== "running" || !target) throw new Error("Session is not running");
  if (child instanceof SpritePty && request.op !== "stop" && (generation === undefined || child.inputGeneration !== generation))
    throw new Refusal("unsupported", "The Sprite terminal has not caught up. Check the screen before sending input.");
  if (request.op === "input" && !request.force && attention.state === "needs-you" && attention.prompt && blockShown(attention.prompt))
    throw new Refusal("prompt-open");
  if (terminal && request.op === "input" && request.text.includes("\n") && !terminal.modes.bracketedPasteMode)
    throw new Error("This terminal has not enabled multiline paste. Send one line or use native attach.");
  flush();
  const intent = append("input-intent", { ...request, requestId: reqId, ...(target instanceof SpritePty ? { spriteDigest: digest } : {}) });
  const receipt: StoredReceipt = { requestId: reqId, state: "uncertain", seq: intent.seq, digest };
  receipts.set(reqId, receipt);
  const message = request.op === "input" && request.submit ? request.text : undefined;
  const finish = (status: Receipt["state"]) => {
    const result = append("input-result", { requestId: reqId, state: status, ...(status === "delivered" ? { message } : {}) });
    receipt.state = status;
    receipt.seq = result.seq;
  };
  if (target instanceof HeadlessProcessRuntime) {
    refreshControl(request);
    if (request.op === "stop") {
      stopStream();
      finish("delivered");
      if (permissionChannel?.waiting()) permissionChannel.retire("stopped");
      return publicReceipt(receipt);
    }
    if (request.op !== "input") throw new Refusal("unsupported");
    const written = target.writeInput(request.text + (request.submit ? "\n" : ""));
    return async () => {
      const status = await written.then(() => "delivered" as const, () => "uncertain" as const);
      finish(status);
      return publicReceipt(receipt);
    };
  }
  const { write, stop, delivery } = inputWriter(target, receipt, message);
  let retireWaiting = false;
  let endFencedNative = false;
  if (request.op === "input") {
    write(terminal?.modes.bracketedPasteMode ? `\x1b[200~${request.text}\x1b[201~` : request.text, !request.submit);
    if (request.submit) write("\r");
  } else if (request.op === "raw") write(request.text);
  else if (request.op === "key") {
    write({ interrupt: "\x03", enter: "\r", escape: "\x1b", up: "\x1b[A", down: "\x1b[B", tab: "\t" }[request.key]);
  } else if (permissionChannel?.waiting()) retireWaiting = true;
  else if (nativeRestartHold) {
    transcriptWatch.stopRequested();
    endFencedNative = true;
  } else {
    haltRequested = true;
    transcriptWatch.stopRequested();
    if (target instanceof SpritePty) armSpriteHalt(target);
    stop();
  }
  if (!delivery) finish("delivered");
  refreshControl(request);
  if (retireWaiting) permissionChannel!.retire("stopped");
  if (endFencedNative) endSession?.();
  if (!delivery) return publicReceipt(receipt);
  return async () => {
    const online = () => target instanceof SpritePty && target.online;
    const wait = online() && (request.op === "stop" || request.op === "input");
    await delivery.finish(undefined, wait);
    const queued = (!wait || !online()) && receipt.state === "uncertain";
    return queued ? { ...publicReceipt(receipt), accepted: true as const } : publicReceipt(receipt);
  };
}

type RefusalCode = "prompt-open" | "prompt-changed" | "unsupported" | "invalid-option" | "text-not-accepted"
  | "control-busy" | "control-lost" | "snapshot-unavailable" | "resize-refused";
class Refusal extends Error {
  constructor(readonly code: RefusalCode, message: string = code) {
    super(message);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const arrow = (key: "up" | "down") =>
  (terminal?.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") +
  (key === "up" ? "A" : "B");

async function answer(request: AnswerRequest | TeamAnswerRequest): Promise<InputReply> {
  if (!terminal) throw new Refusal("unsupported");
  const reqId = request.requestId.toLowerCase();
  const teamRequest = request.op === "team-answer" ? request : undefined;
  const answerText = request.op === "answer" ? request.text : teamRequest?.choice === "reject" ? teamRequest.text : undefined;
  const digest = requestDigest(request);
  const previous = receipts.get(reqId);
  if (previous) {
    if (previous.digest !== digest || (previous.result === undefined && !teamRequest && session.runtime?.transport !== "sprite"))
      throw new Error("Request ID already belongs to different input");
    return publicReceipt(previous);
  }
  if (teamRequest) {
    if (provider === "codex") throw new Refusal("unsupported");
    if (invalidatedTeamPermissionDecisions.has(teamRequest.decisionId)) throw new Refusal("unsupported");
    const actual = session.team;
    const assigned = teamRequest.assignment;
    let cwd: string;
    try { cwd = realpathSync(session.cwd); }
    catch { throw new Refusal("unsupported"); }
    if (!actual || teamRequest.targetSessionId !== session.id ||
        actual.runId !== assigned.runId || actual.memberId !== assigned.memberId ||
        actual.revision !== assigned.revision || actual.role !== assigned.role || actual.taskId !== assigned.taskId ||
        teamRequest.targetCwd !== cwd ||
        session.runtime?.nativeUi || session.runtime?.transport !== "pty")
      throw new Refusal("unsupported");
    if (teamRequest.actor.id !== `team-permission:${teamRequest.decisionId}` ||
        teamRequest.actor.label !== "Team permission" || !/^[a-f0-9-]{36}$/i.test(teamRequest.decisionId) ||
        teamRequest.choice === undefined && !/^[a-f0-9-]{36}$/i.test(teamRequest.coordinatorMemberId ?? "") ||
        !/^[a-f0-9]{64}$/i.test(teamRequest.policyHash) ||
        !Number.isFinite(Date.parse(teamRequest.expiresAt)) || Date.parse(teamRequest.expiresAt) <= Date.now())
      throw new Refusal("prompt-changed");
    checkControl(teamRequest);
  } else if (request.op === "answer" && !request.missionManaged) checkControl(request);
  const acceptedControlGeneration = controlChangeGeneration;
  const pty = child, started = Date.now();
  if (state.status !== "running" || !pty)
    throw new Error("Session is not running");
  const generation = pty instanceof SpritePty ? pty.answerGeneration : undefined;
  if (pty instanceof SpritePty && !pty.writesNow) throw new Refusal("prompt-changed", "The Sprite link has input it has not written. Nothing was typed.");
  const prompt = attention.prompt;
  if (
    attention.state !== "needs-you" ||
    !prompt ||
    prompt.id !== request.promptId ||
    !prompt.hash ||
    (request.op === "answer" && staleRevision(request, prompt))
  )
    throw new Refusal("prompt-changed");
  const current = screenPrompt();
  if (!current || hashOf(current.fingerprint) !== prompt.hash)
    throw new Refusal("prompt-changed");
  const delegatedRoles = teamRequest?.choice === "reject" ? ["reject", "reject-with-feedback"] : ["accept"];
  const delegatedOption = !teamRequest ? undefined : teamRequest.choice === "reject" ? oneShotRejectOption(prompt)
    : teamRequest.choice === "accept" ? agentAcceptOption(prompt) : oneShotPermissionOption(prompt);
  const showsReviewed = (now: ReturnType<typeof screenPrompt>) => Boolean(teamRequest && now &&
    hashOf(now.fingerprint) === prompt.hash && now.title === prompt.title && now.detail === prompt.detail &&
    (prompt.tool || now.pinned) && now.options.some(option => option.index === teamRequest.option && delegatedRoles.includes(option.role)));
  if (teamRequest && (teamRequest.promptId !== prompt.id || teamRequest.promptHash !== prompt.hash ||
      teamRequest.evidenceHash !== permissionEvidenceHash(prompt) ||
      delegatedOption !== teamRequest.option || !showsReviewed(current)))
    throw new Refusal("prompt-changed");
  if (prompt.multiSelect || current.multiSelect)
    throw new Refusal("unsupported");
  if (request.option !== undefined && !current.options.some(option => option.index === request.option))
    throw new Refusal("invalid-option");
  const yesNo = current.kind === "yes-no";
  if (teamRequest && yesNo) throw new Refusal("unsupported");
  const feedback = current.options.find(
    (o) => o.role === "reject-with-feedback",
  );
  const plainClaudeNotice = teamRequest?.choice === "reject" && provider === "claude" &&
    current.options[teamRequest.option]?.role === "reject" && isRequesterNotice(answerText);
  if (
    answerText !== undefined && !plainClaudeNotice &&
    (!prompt.acceptsText ||
      yesNo ||
      !feedback ||
      (request.option !== undefined && request.option !== feedback.index) ||
      (answerText.includes("\n") && !terminal.modes.bracketedPasteMode))
  )
    throw new Refusal("text-not-accepted");
  const chosen =
    request.option !== undefined ? current.options[request.option] : feedback;
  if (!chosen) throw new Refusal("invalid-option");
  const from = current.highlighted ?? 0;
  const keys: string[] = yesNo
    ? [chosen.role === "accept" ? "y" : "n", "enter"]
    : [
        ...Array<string>(Math.abs(chosen.index - from)).fill(
          chosen.index > from ? "down" : "up",
        ),
        "enter",
      ];
  flush();
  const intent = append("input-intent", {
    op: "answer",
    ...(pty instanceof SpritePty ? { spriteDigest: digest } : {}),
    requestId: reqId,
    promptId: prompt.id,
    option: chosen.index,
    keys,
    ...(answerText !== undefined ? { text: answerText } : {}),
    ...("operationIdentity" in request && request.operationIdentity ? { operationIdentity: request.operationIdentity } : {}),
    ...(teamRequest ? { delegation: {
      decisionId: teamRequest.decisionId,
      ...(teamRequest.coordinatorMemberId ? { coordinatorMemberId: teamRequest.coordinatorMemberId } : {}),
      ...(teamRequest.choice ? { choice: teamRequest.choice } : {}),
      targetSessionId: teamRequest.targetSessionId,
      assignment: teamRequest.assignment,
      targetCwd: teamRequest.targetCwd,
      expiresAt: teamRequest.expiresAt,
      policyHash: teamRequest.policyHash,
      promptHash: teamRequest.promptHash,
      evidenceHash: teamRequest.evidenceHash,
    } } : {}),
  });
  const receipt: StoredReceipt = {
    requestId: reqId,
    state: "uncertain",
    seq: intent.seq,
    digest,
    ...(teamRequest || pty instanceof SpritePty ? {} : { result: "refused" as AnswerResult }),
  };
  receipts.set(reqId, receipt);
  const { write, delivery } = inputWriter(pty, receipt, undefined, false);
  const unchanged = () => {
    const now = screenPrompt();
    return now && hashOf(now.fingerprint) === prompt.hash ? now : null;
  };
  const beforeWrite = (reviewedScreen = true, beforeEcho?: string) => {
    if (teamRequest && invalidatedTeamPermissionDecisions.has(teamRequest.decisionId)) throw new Refusal("control-lost");
    if (teamRequest && Date.parse(teamRequest.expiresAt) <= Date.now()) throw new Refusal("prompt-changed");
    if (teamRequest) checkControl(teamRequest);
    else if (controlChangeGeneration !== acceptedControlGeneration) throw new Refusal("control-lost");
    if (state.status !== "running" || child !== pty || (reviewedScreen && !sameRevision(attention.prompt, prompt))) throw new Refusal("prompt-changed");
    if (teamRequest && (!session.team || session.team.runId !== teamRequest.assignment.runId ||
        session.team.memberId !== teamRequest.assignment.memberId || session.team.revision !== teamRequest.assignment.revision ||
        session.team.role !== teamRequest.assignment.role || session.team.taskId !== teamRequest.assignment.taskId))
      throw new Refusal("unsupported");
    const echoed = beforeEcho && spriteKeyEcho(beforeEcho, screen(), keys[0]);
    if (pty instanceof SpritePty) {
      if (generation === undefined || generation !== pty.answerGeneration || !pty.writesNow) throw new Refusal("prompt-changed");
      if (reviewedScreen && !unchanged() && !echoed) throw new Refusal("prompt-changed");
    } else if (beforeEcho && screen() !== beforeEcho && !echoed) throw new Refusal("prompt-changed");
    if (teamRequest && reviewedScreen && !showsReviewed(screenPrompt())) throw new Refusal("prompt-changed");
    if (!reviewedScreen && screenPrompt()) throw new Refusal("prompt-changed");
  };
  answering = prompt.id;
  try {
    let result: AnswerResult = "still-open";
    if (yesNo) {
      beforeWrite();
      const beforeEcho = screen();
      write(keys[0], false);
      await sleep(40);
      beforeWrite(true, beforeEcho);
      write("\r", true);
    } else {
      for (const key of keys.slice(0, -1)) {
        beforeWrite();
        write(arrow(key as "up" | "down"), false);
        await sleep(40);
      }
      let onTarget = false;
      for (const until = Date.now() + 500; ; ) {
        await sleep(40);
        beforeWrite();
        const now = unchanged();
        if (!now) break;
        if (now.highlighted === undefined || now.highlighted === chosen.index) {
          onTarget = true;
          break;
        }
        if (Date.now() >= until) break;
      }
      if (onTarget) { beforeWrite(); write("\r", answerText === undefined); answeringLease = request.leaseId; }
      else result = "changed";
    }
    if (result !== "changed")
      for (const until = Date.now() + 1500; Date.now() < until; ) {
        await sleep(100);
        if (!unchanged()) {
          result = "closed";
          break;
        }
      }
    const closePrompt = () => {
      if (attention.prompt?.id === prompt.id)
        record({ kind: "prompt-closed", promptId: prompt.id, reason: "answered-here", label: chosen.label }, "host");
    };
    let typed = false;
    if (result === "closed") {
      if (!delivery) closePrompt();
      if (answerText !== undefined) {
        try {
          await sleep(150);
          const drawn = pty instanceof SpritePty ? pty.screenCursor : undefined;
          for (const until = Math.min(Date.now() + 1000, started + 2700); pty instanceof SpritePty && pty.online && !pty.writesNow && Date.now() < until; ) await sleep(20);
          beforeWrite(false);
          if (pty instanceof SpritePty && pty.screenCursor !== drawn) throw new Refusal("prompt-changed", "The Sprite screen changed while feedback was waiting.");
          if (attention.prompt && attention.prompt.id !== prompt.id) throw new Refusal("prompt-changed");
          write((terminal.modes.bracketedPasteMode ? `\x1b[200~${answerText}\x1b[201~` : answerText) + "\r", true);
          typed = true;
        } catch (error) {
          if (!(error instanceof Refusal) || !plainClaudeNotice && (teamRequest || delivery)) throw error;
          if (!plainClaudeNotice) {
            receipt.result = result;
            record({ kind: "answer", promptId: prompt.id, requestId: reqId,
              option: { index: chosen.index, label: chosen.label }, text: false, result }, "host");
            return publicReceipt(receipt);
          }
        }
      }
    }
    const complete = () => {
      if (receipt.state === "delivered" || !delivery) {
        if (delivery && result === "closed") closePrompt();
        record({
          kind: "answer", promptId: prompt.id, requestId: reqId,
          option: { index: chosen.index, label: chosen.label }, text: typed, result,
        }, "host");
      }
      if (!delivery) {
        const done = append("input-result", { requestId: reqId, state: "delivered", result });
        receipt.state = "delivered";
        receipt.seq = done.seq;
        receipt.result = result;
      }
      refreshControl(request);
      return publicReceipt(receipt);
    };
    if (!delivery) return complete();
    return async () => {
      await delivery.finish(result, pty instanceof SpritePty && pty.online);
      return complete();
    };
  } catch (error) {
    if (teamRequest) return publicReceipt(receipt);
    throw error;
  } finally {
    answering = answeringLease = undefined;
  }
}

function validTeamPermissionExpansion(request: TeamPermissionExpansionRequest) {
  const rawAssignment: unknown = request.assignment;
  const expected: unknown = request.expected;
  if (!rawAssignment || typeof rawAssignment !== "object" || Array.isArray(rawAssignment) ||
      !expected || typeof expected !== "object" || Array.isArray(expected)) return false;
  const assignment = rawAssignment as TeamAssignment;
  const screen = expected as TeamPermissionExpansionRequest["expected"];
  return typeof request.requestId === "string" && /^[a-f0-9-]{36}$/i.test(request.requestId) &&
    request.targetSessionId === session.id &&
    /^[a-f0-9-]{36}$/i.test(assignment.runId) && /^[a-f0-9-]{36}$/i.test(assignment.memberId) &&
    Number.isInteger(assignment.revision) && assignment.revision > 0 &&
    (TEAM_ROLE_VALUES as readonly string[]).includes(assignment.role) &&
    (assignment.taskId === undefined || typeof assignment.taskId === "string") &&
    Number.isInteger(screen.promptId) && screen.promptId >= 1 &&
    /^[a-f0-9]{64}$/i.test(screen.promptHash) && /^[a-f0-9]{64}$/i.test(screen.evidenceHash) &&
    typeof screen.targetCwd === "string" && screen.targetCwd.length > 0 && screen.targetCwd.length <= 4096 &&
    typeof screen.expiresAt === "string" && Number.isFinite(Date.parse(screen.expiresAt)) &&
    validActor(request.actor) && typeof request.leaseId === "string" && request.leaseId.length > 0 && request.leaseId.length <= 80;
}

function expandTeamPermission(request: TeamPermissionExpansionRequest): Receipt {
  const reqId = request.requestId.toLowerCase();
  const digest = requestDigest(request);
  const previous = receipts.get(reqId);
  if (previous) {
    if (previous.digest !== digest) throw new Error("Request ID already belongs to different input");
    return publicReceipt(previous);
  }
  if (!validTeamPermissionExpansion(request)) throw new Error("Invalid collapsed permission expansion request");

  throw new Refusal("unsupported");
}

function validSessionPermissionAnswer(request: SessionPermissionAnswerRequest) {
  return typeof request.requestId === "string" && request.requestId.length >= 1 && request.requestId.length <= 80 &&
    typeof request.decisionId === "string" && /^[A-Za-z0-9._:-]{1,100}$/.test(request.decisionId) &&
    request.targetSessionId === session.id &&
    typeof request.targetCwd === "string" && request.targetCwd.length > 0 && request.targetCwd.length <= 4096 &&
    Number.isInteger(request.promptId) && request.promptId >= 1 &&
    typeof request.promptHash === "string" && /^[a-f0-9]{64}$/i.test(request.promptHash) &&
    typeof request.evidenceHash === "string" && /^[a-f0-9]{64}$/i.test(request.evidenceHash) &&
    Number.isInteger(request.option) && request.option >= 0 && validActor(request.actor) &&
    (request.text === undefined || isRequesterNotice(request.text)) &&
    typeof request.leaseId === "string" && request.leaseId.length > 0 && request.leaseId.length <= 80;
}

async function answerSessionPermission(request: SessionPermissionAnswerRequest): Promise<Receipt & { result?: AnswerResult }> {
  const reqId = request.requestId.toLowerCase();
  const { actor: _actor, leaseId: _leaseId, ...rawInput } = request;
  const input = { ...rawInput, requestId: reqId };
  const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const previous = receipts.get(reqId);
  if (previous) {
    if (previous.digest !== digest) throw new Error("Request ID already belongs to different input");
    return publicReceipt(previous);
  }
  const pty = child;
  const assertTarget = () => {
    if (provider === "codex" || session.team || request.targetSessionId !== session.id || handoffReceipt ||
        session.runtime?.nativeUi || session.runtime?.transport !== "pty")
      throw new Refusal("unsupported");
    if (invalidatedSessionPermissionDecisions.has(request.decisionId)) throw new Refusal("control-lost");
    let cwd: string;
    try { cwd = realpathSync(session.cwd); }
    catch { throw new Refusal("unsupported"); }
    if (cwd !== request.targetCwd ||
        request.actor.id !== `session-permission:${request.decisionId}` || request.actor.label !== SESSION_PERMISSION_ACTOR_LABEL)
      throw new Refusal("unsupported");
    checkControl(request);
    if (state.status !== "running" || !pty || child !== pty) throw new Refusal("prompt-changed");
  };
  assertTarget();
  const prompt = attention.prompt;
  if (attention.state !== "needs-you" || !prompt || prompt.id !== request.promptId || prompt.hash !== request.promptHash ||
      permissionEvidenceHash(prompt) !== request.evidenceHash)
    throw new Refusal("prompt-changed");
  if (prompt.multiSelect) throw new Refusal("unsupported");
  const choices = permissionChoices(prompt);
  const role = request.option === choices.accept ? "accept" : request.option === choices.reject ? "reject" : undefined;
  if (!role) throw new Refusal("invalid-option");
  const text = request.text;
  if (text !== undefined && (role !== "reject" || !rejectTakesText(prompt, request.option))) throw new Refusal("text-not-accepted");
  const showsReviewed = (now: ReturnType<typeof screenPrompt>) => Boolean(now &&
    hashOf(now.fingerprint) === prompt.hash && now.title === prompt.title && now.detail === prompt.detail &&
    (prompt.tool || now.pinned) && !now.multiSelect && (text === undefined || now.acceptsText) &&
    now.options.some(option => option.index === request.option && (role === "accept" ? option.role === "accept"
      : text !== undefined ? option.role === "reject-with-feedback" : option.role === "reject" || option.role === "reject-with-feedback")));
  const current = screenPrompt();
  if (!current || !showsReviewed(current)) throw new Refusal("prompt-changed");
  if (current.kind === "yes-no") throw new Refusal("unsupported");
  const chosen = current.options.find(option => option.index === request.option)!;
  const from = current.highlighted ?? 0;
  const keys = [...Array<string>(Math.abs(chosen.index - from)).fill(chosen.index > from ? "down" : "up"), "enter"];
  flush();
  const intent = append("input-intent", {
    op: "session-permission-answer", requestId: reqId, promptId: prompt.id, option: chosen.index, keys,
    ...(text !== undefined ? { text } : {}),
    delegation: { decisionId: request.decisionId, targetSessionId: request.targetSessionId, targetCwd: request.targetCwd,
      promptHash: request.promptHash, evidenceHash: request.evidenceHash },
  });
  const receipt: StoredReceipt = { requestId: reqId, state: "uncertain", seq: intent.seq, digest };
  receipts.set(reqId, receipt);
  const unchanged = () => {
    const now = screenPrompt();
    return now && hashOf(now.fingerprint) === prompt.hash ? now : null;
  };
  const beforeWrite = () => {
    assertTarget();
    if (!showsReviewed(screenPrompt())) throw new Refusal("prompt-changed");
  };
  answering = prompt.id;
  try {
    let result: AnswerResult = "still-open";
    for (const key of keys.slice(0, -1)) {
      beforeWrite();
      pty!.write(arrow(key as "up" | "down"));
      await sleep(40);
    }
    let onTarget = false;
    for (const until = Date.now() + 500; ; ) {
      await sleep(40);
      beforeWrite();
      const now = unchanged();
      if (!now) break;
      if (now.highlighted === undefined || now.highlighted === chosen.index) { onTarget = true; break; }
      if (Date.now() >= until) break;
    }
    if (onTarget) { beforeWrite(); pty!.write("\r"); }
    else result = "changed";
    if (result !== "changed")
      for (const until = Date.now() + 1500; Date.now() < until; ) {
        await sleep(100);
        if (!unchanged()) { result = "closed"; break; }
      }
    if (result === "closed" && attention.prompt?.id === prompt.id)
      record({ kind: "prompt-closed", promptId: prompt.id, reason: "answered-here", label: chosen.label }, "host");
    if (result === "closed" && text !== undefined) {
      await sleep(150);
      const noDialog = () => { assertTarget(); if (screenPrompt() || attention.prompt && attention.prompt.id !== prompt.id) throw new Refusal("prompt-changed"); };
      noDialog();
      pty!.write(terminal?.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text);
      noDialog();
      pty!.write("\r");
    }
    record({ kind: "answer", promptId: prompt.id, requestId: request.requestId, option: { index: chosen.index, label: chosen.label }, text: text !== undefined, result }, "host");
    const done = append("input-result", { requestId: request.requestId, state: "delivered", result });
    receipt.state = "delivered";
    receipt.seq = done.seq;
    receipt.result = result;
    refreshControl(request);
    return publicReceipt(receipt);
  } catch {
    return publicReceipt(receipt);
  } finally {
    answering = undefined;
  }
}

function validAnswer(request: AnswerRequest) {
  return (
    typeof request.requestId === "string" &&
    request.requestId.length <= 80 &&
    Number.isInteger(request.promptId) &&
    request.promptId >= 1 &&
    (request.option !== undefined || request.text !== undefined) &&
    (request.option === undefined ||
      (Number.isInteger(request.option) && request.option >= 0)) &&
    (request.text === undefined ||
      (typeof request.text === "string" &&
        request.text.length >= 1 &&
        request.text.length <= 32000 &&
        !/[\x00-\x08\x0b-\x1f\x7f]/.test(request.text)))
  );
}
function validTeamAnswer(request: TeamAnswerRequest) {
  return request.targetSessionId === session.id && teamAnswerWorkerRequestSchema.safeParse(request).success;
}

const server = createServer((socket) => {
  socket.setEncoding("utf8");
  socket.setTimeout(5000, () => socket.destroy());
  let data = "";
  socket.on("error", () => {});
  socket.on("data", async (chunk) => {
    data += chunk;
    if (data.length > 96 * 1024) return socket.destroy();
    const end = data.indexOf("\n");
    if (end < 0) return;
    socket.pause();
    socket.setTimeout(0);
    try {
      const request = JSON.parse(data.slice(0, end)) as WorkerRequest;
      if (resumingSprite && request.op !== "state" && request.op !== "snapshot") throw new Refusal("unsupported");
      if (structured && (["resize", "snapshot", "raw", "key", "team-answer", "session-permission-answer", "team-permission-expand"].includes(request.op) ||
          (request.op === "answer" && !permissionChannel?.owns(request.promptId, request.requestId))))
        throw new Refusal("unsupported", "Headless sessions do not provide a terminal screen");
      let result: unknown;
      if (request.op === "state") {
        currentControl();
        const sizeIndexCoveredSeq = sizeIndex.coveredSeq(journal.seq);
        const spriteWatchdog = state.spriteWatchdog && spriteOfflineAt !== undefined
          && state.spriteWatchdog.phase === "disconnected"
          && state.spriteWatchdog.advisoryExpiryAt
          && Date.now() >= Date.parse(state.spriteWatchdog.advisoryExpiryAt)
          ? { ...state.spriteWatchdog, phase: "lease-expired-unconfirmed" as const }
          : state.spriteWatchdog;
        result = {
          ...state,
          ...(spriteWatchdog ? { spriteWatchdog } : {}),
          ...(spriteOfflineAt !== undefined && state.status === "running" ? { status: "unavailable" } : {}),
          ...(sizeIndexCoveredSeq !== undefined ? { sizeIndexCoveredSeq } : {}),
          attention,
          seq: journal.seq,
          screen: request.screen ? screen() : "",
        };
      } else if (request.op === "events") {
        if (!structured) throw new Refusal("unsupported");
        if (state.status === "recording-error") throw new Error("Recording failed");
        const { after = 0, limit = 200, types } = request;
        if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
            (types !== undefined && (!Array.isArray(types) || !types.every(type => typeof type === "string"))))
          throw new Error("Invalid event page");
        result = readIndexedEvents(dir, key, session.id, after, limit, types && new Set(types));
      } else if (request.op === "handoff-stop") {
        result = await serialize(async () => {
          if (child instanceof SpritePty || !handoffReceipt || !session.handoff?.policy || !child || !/^[a-f0-9-]{36}$/.test(request.requestId)) throw new Refusal("unsupported");
          checkControl({});
          if (state.handoffQuiescence?.requestId === request.requestId) return state;
          if (state.status !== "running") throw new Error("The source exited without a verified handoff process receipt");
          handoffStopping = true;
          transcriptWatch.stopRequested();
          try {
            await stopHandoffProcesses(child.pid, processes => append("lifecycle", { handoffStopIntent: { requestId: request.requestId, processes } }));
            state = { ...state, handoffQuiescence: { requestId: request.requestId, verifiedAt: new Date().toISOString(), scope: "process-group-and-observed-descendants" } };
            append("lifecycle", { handoffQuiescence: state.handoffQuiescence }); persist();
            return state;
          } finally { handoffStopping = false; }
        });
      } else if (request.op === "snapshot") {
        result = await serialize(snapshot);
      } else if (request.op === "native-info") {
        result = native?.info() ?? null;
      } else if (request.op === "executor-connect") {
        if (!executor || !config.executorTokenHash || typeof request.token !== "string" ||
            !/^[a-f0-9]{64}$/.test(request.token) ||
            createHash("sha256").update(request.token).digest("hex") !== config.executorTokenHash ||
            !["starting", "running"].includes(state.status)) throw new Refusal("unsupported");
        result = executor.attach();
      } else if (request.op === "workspace-export") {
        if (!["sync/export", "sync/blob"].includes(String((request as { method?: unknown }).method))) throw new Refusal("unsupported");
        const parsed = workerWorkspaceExportRequestSchema.safeParse(request); if (!parsed.success) throw new Error(request.method === "sync/blob" && request.hash === undefined ? "A content hash is required" : "Invalid workspace export request");
        if (!hybrid) throw new Refusal("unsupported");
        result = await hybrid.control(parsed.data.method, parsed.data.method === "sync/blob" ? { hash: parsed.data.hash } : {});
      } else if (request.op === "native-connect") {
        result = await serialize(() => {
          if (!native || !request.actor || !request.leaseId || state.status !== "running") throw new Refusal("unsupported");
          return native.connect(request);
        });
      } else if (request.op === "control") {
        result = changeControl(request);
      } else if (request.op === "team-answer-invalidate") {
        if (!/^[a-f0-9-]{36}$/i.test(request.decisionId)) throw new Error("Invalid delegated decision identity");
        invalidatedTeamPermissionDecisions.add(request.decisionId);
        if (controller?.actorId === `team-permission:${request.decisionId}`) {
          controller = null;
          controlChangeGeneration++;
          state = { ...state, control: null };
          persist();
        }
        result = { invalidated: true };
      } else if (request.op === "session-permission-invalidate") {
        if (typeof request.decisionId !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(request.decisionId)) throw new Error("Invalid permission decision identity");
        invalidatedSessionPermissionDecisions.add(request.decisionId);
        if (invalidatedSessionPermissionDecisions.size > 512) invalidatedSessionPermissionDecisions.delete(invalidatedSessionPermissionDecisions.values().next().value!);
        if (controller?.actorId === `session-permission:${request.decisionId}`) {
          controller = null;
          controlChangeGeneration++;
          state = { ...state, control: null };
          persist();
        }
        result = { invalidated: true };
      } else if (request.op === "resize") {
        if (!terminal || !isPtyTerminalSize(request.cols, request.rows)) throw new Error("Invalid terminal size");
        result = await serialize(async () => {
          checkControl(request);
          if (state.status === "exited" || state.status === "recording-error") throw new Error("Session is not running");
          let drainRefused = false;
          await withTerminalBarrier(() => {
            if (screenActivity.hasPendingRawOutput()) checkScreen();
            terminal.resize(request.cols, request.rows);
            screenActivity.rebaseline(screen().split("\n"), provider);
            const terminalSize = { cols: terminal.cols, rows: terminal.rows };
            if (state.terminalSize?.cols !== terminalSize.cols || state.terminalSize?.rows !== terminalSize.rows) {
              state = { ...state, terminalSize };
              const resized = append("lifecycle", { event: "resize", cols: terminalSize.cols, rows: terminalSize.rows });
              sizeIndex.append(resized.seq, terminalSize);
              persist();
            }
            refreshControl(request);
          }, () => {
            child?.resize(request.cols, request.rows);
          }, () => {
            drainRefused = true;
            child?.resize(terminal.cols, terminal.rows);
          }).catch(error => { throw drainRefused ? new Refusal("resize-refused", (error as Error).message) : error; });
          return { ok: true };
        });
      } else if (request.op === "answer") {
        if (!validAnswer(request)) throw new Error("Invalid answer request");
        const generation = child instanceof SpritePty ? child.answerGeneration : undefined;
        result = await serializeInput(() => {
          if (state.status === "recording-error") throw new Error("Recording failed");
          if (child instanceof SpritePty && (generation === undefined || child.answerGeneration !== generation))
            throw new Refusal("prompt-changed");
          if (!permissionChannel?.owns(request.promptId, request.requestId)) return answer(request);
          if (!request.missionManaged) checkControl(request);
          if (!permissionChannel.answered(request.requestId) && staleRevision(request, attention.prompt?.id === request.promptId ? attention.prompt : undefined)) throw new Refusal("prompt-changed");
          return permissionChannel.answer(request);
        });
      } else if (request.op === "team-answer") {
        if (!validTeamAnswer(request)) throw new Error("Invalid delegated answer request");
        result = await serializeInput(() => answer(request));
      } else if (request.op === "team-permission-expand") {
        if (!validTeamPermissionExpansion(request)) throw new Error("Invalid collapsed permission expansion request");
        result = await serialize(() => expandTeamPermission(request));
      } else if (request.op === "session-permission-answer") {
        if (!validSessionPermissionAnswer(request)) throw new Error("Invalid session permission answer request");
        result = await serialize(() => answerSessionPermission(request));
      } else {
        if (
          !["input", "raw", "key", "stop"].includes(request.op) ||
          typeof request.requestId !== "string" ||
          request.requestId.length > 80
        )
          throw new Error("Invalid input request");
        if (
          request.op === "raw" &&
          (typeof request.text !== "string" || request.text.length > 8192)
        )
          throw new Error("Invalid terminal input");
        if (
          request.op === "input" &&
          (typeof request.text !== "string" ||
            request.text.length > 32000 ||
            /[\x00-\x08\x0b-\x1f\x7f]/.test(request.text))
        )
          throw new Error("Input contains terminal control characters");
        if (request.op === "input" && request.force !== undefined && typeof request.force !== "boolean")
          throw new Error("Invalid input request");
        if (request.op === "key" && !["interrupt", "enter", "escape", "up", "down", "tab"].includes(request.key))
          throw new Error("Invalid key");
        const generation = child instanceof SpritePty && request.op !== "stop"
          ? await child.prepareInput(() => screenPrompt()?.fingerprint) : undefined;
        result = await serializeInput(() => deliver(request, generation));
      }
      socket.end(JSON.stringify({ result }) + "\n");
    } catch (error) {
      socket.end(JSON.stringify({
        error: (error as Error).message, ...(error instanceof Refusal ? { code: error.code } : {}),
      }) + "\n");
    }
  });
});

const hookToken = randomBytes(32).toString("hex");
let resumeProvider: ((nativeSessionId: string) => void) | undefined;
let endSession: (() => void) | undefined;
const permissionChannel = config.permissionChannel && session.headless?.channel && provider === "claude"
  ? new HeadlessChannelWorker({
      sessionId: session.id,
      token: channelToken(key, session.id),
      socket: config.permissionChannel.socket,
      record: data => append("lifecycle", { permissionChannel: data }).seq,
      openPrompt: prompt => record({ kind: "prompt-open", prompt }, "protocol").seq,
      closePrompt: (promptId, label) => {
        if (attention.prompt?.id === promptId) record({ kind: "prompt-closed", promptId, reason: "answered-here", label }, "host");
      },
      publish: view => { state = { ...state, permissionChannel: view }; persist(); },
      resume: nativeSessionId => {
        if (!resumeProvider) throw new Error("The provider cannot be resumed");
        resumeProvider(nativeSessionId);
      },
      end: () => endSession?.(),
      refusal: code => new Refusal(code),
    }, recovery?.channel)
  : undefined;
if (permissionChannel) setInterval(() => { try { permissionChannel.tick(); } catch { recordingFailure(); } }, 60_000).unref();
const wantsHooks = provider === "antigravity" ||
  !session.runtime?.nativeUi &&
  (Boolean(session.handoff?.policy) || session.nativeArgs === undefined) &&
  (Boolean(session.handoff?.policy) || Boolean(session.team) || provider === "demo" || Boolean(permissionChannel) ||
    (provider === "claude" && config.attention.hooks.claude) ||
    (provider === "codex" && config.attention.hooks.codex));
const hookServer = wantsHooks
  ? await startHookServer({
      token: hookToken,
      onPayload: onHook,
      onError: () =>
        publish({ ...attention, hookErrors: attention.hookErrors + 1 }),
    }).catch(() => null)
  : null;
async function exitWorker(code: number) {
  clearTimeout(haltDetachTimer);
  haltDetachTimer = undefined;
  if (child instanceof SpritePty) child.close();
  native?.stop();
  const workspaceClosing = hybrid?.close();
  executor?.close();
  server.close();
  hookServer?.close();
  evidenceReader?.close();
  await workspaceClosing?.catch(() => {});
  try { unlinkSync(workerSocket); } catch {}
  process.exit(code);
}

function fatalExit(reason?: unknown) {
  try {
    const message = (reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "The worker terminated unexpectedly").slice(0, 4000);
    record({ kind: "error", where: "host", message }, "protocol");
    persist();
  } catch {}
  if (!stream) process.exit(1);
  streamStopped = true;
  void stream.stop(0).then(() => process.exit(1));
}
server.on("error", fatalExit);
server.listen(workerSocket, async () => {
  chmodSync(workerSocket, 0o600);
  try {
    if (!journal.seq) append("lifecycle", { status: "starting", provider, contextVersion: session.contextVersion });
    persist();
    const hooks = hookServer ? { url: hookServer.url, token: hookToken } : null;
    const remote = session.runtime?.transport === "sprite";
    if (remote && (!config.sprite || !session.team || !hooks || session.runtime?.transport !== "sprite" || session.runtime.sprite.name !== config.sprite.name))
      throw new Error("Missing Sprite bootstrap or member hook channel");
    const { env, egress } = remote ? { env: {} as Record<string, string>, egress: { status: "off", env: {} } }
      : await localWorkerEnvironment(config, executionIdentity, hooks, data => append("lifecycle", data));
    const relayPath = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./hook-relay.ts" : "./hook-relay.js", import.meta.url));
    const localLaunch = (selected: typeof profile, prompt: string) => buildLaunch(
      provider, selected, prompt, hooks, relayPath, config.attention.hooks, Boolean(session.team), session.teamModelProfile,
      session.handoff?.policy ? session.id : undefined, session.workspaceTrusted ? session.cwd : undefined,
      Boolean(session.team?.entryTools), permissionChannel?.run ?? false, egress.status !== "off", config.codeMode,
      session.runtime?.nativeUi ? 0 : session.nativeArgs?.length,
    );
    let launch = remote ? profile : localLaunch(profile, config.prompt);
    let restartNativeObserver: ((restoredThreadId: string) => void) | undefined;
    if (session.runtime?.nativeUi === "codex") {
      let codexRecovery: ReturnType<typeof prepareCodexWorkerExecution> | undefined;
      if (session.workspace) {
        codexRecovery = prepareCodexWorkerExecution({ file: join(dir, CODEX_ENVIRONMENT_STATE_FILE), key, scope: `${session.id}:codex-environments`, workspace: session.workspace, resumeThreadId: session.resumeNativeSession?.id });
        hybrid = await createHybridWorkspace({
          workspace: session.workspace, directory: join(dir, "workspace"), sharedPoolDirectory: join(stateDir, "workspace-pool"),
          command: profile.command, commandArgs: profile.args, egress: egress.env,
          ...(profile.workspaceDir ? { workspaceDirectory: join(profile.workspaceDir, session.id), sharedWorkspace: profile.sharedWorkspace } : {}),
          record: data => { append("lifecycle", { execution: data }); },
          publish: execution => {
            state = { ...state, execution };
            executor?.pause(execution.location !== "laptop" || execution.state !== "online");
            persist();
          },
          select: async execution => {
            if (!native || !("selectExecution" in native)) throw new Error("Codex execution selection is unavailable");
            await native.selectExecution(execution, () => executor?.retire());
          },
        });
        executor = await createExecutorTunnel({
          cwd: session.workspace.cwd, ...(codexRecovery.environmentId ? { environmentId: codexRecovery.environmentId } : {}),
          onConnection: online => hybrid?.connection(online), onControl: (method, params) => hybrid!.control(method, params),
          onActivity: activity => hybrid?.activity(activity), record: data => { append("lifecycle", { executor: data }); },
        });
        persist();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([executor.ready, new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error("Laptop executor did not connect; no provider turn was started")), 30000);
          })]);
        } finally { clearTimeout(timeout); }
      }
      native = await startNativeCodex({
        profile, cwd: session.cwd, env,
        ...(executor && session.workspace && codexRecovery ? { execution: { ...executor.environment, roots: session.workspace.roots }, environmentState: codexRecovery.environmentState, ...(codexRecovery.resumeThreadId ? { resumeThreadId: codexRecovery.resumeThreadId } : {}) } : {}),
        onExecutionUnavailable: () => hybrid?.providerReady(false),
        onProviderRestart: (phase, restoredThreadId) => {
          if (phase === "restarting") {
            nativeRestartHold = true;
          } else if (phase === "restored" && restoredThreadId) {
            hybrid?.providerReady(native && "supportsExecutionSelection" in native ? native.supportsExecutionSelection : false);
            try { restartNativeObserver?.(restoredThreadId); } finally { nativeRestartHold = false; flushHeldExit?.(); }
          } else {
            nativeRestartHold = true;
            hybrid?.providerReady(false);
            append("lifecycle", { providerRestarted: true, fenced: true });
            persist();
          }
        },
        noAltScreen: (session.nativeArgs ?? []).includes("--no-alt-screen"),
        checkControl: (authority) => {
          if (state.status !== "running" || !authority.actor || !authority.leaseId) throw new Refusal("control-lost");
          checkControl(authority);
        },
        onThread: (id) => {
          state = { ...state, nativeSession: { id, source: "protocol" }, capabilities: { terminalSnapshot: 1, inputControl: 1, nativeUi: "codex" } };
          persist();
        },
        onExit: () => { nativeRestartHold = false; flushHeldExit?.(); child?.kill("SIGTERM"); },
        onSignal: (signal) => {
          if (signal.kind === "provider-limit") limitTracker.fromProtocol(signal); else record(signal, "protocol");
        },
        onMessage: (message) => { recordMessages([message]); },
        record: (method) => { append("input-intent", { op: "native", method }); },
      });
      hybrid?.providerReady(native.supportsExecutionSelection);
      env.INFINITE_NATIVE_TOKEN = native.observerToken;
      launch = { command: profile.command, args: [...profile.args, "--remote", native.url,
        "--remote-auth-token-env", "INFINITE_NATIVE_TOKEN", ...nativeCodexObserverArgs(session.nativeArgs ?? [], config.prompt, Boolean(session.workspace), native.info().sessionId)] };
    }
    if (session.runtime?.nativeUi === "opencode") {
      const settings = validateNativeOpenCodeArgs(session.nativeArgs ?? [], config.prompt);
      native = await startNativeOpenCode({
        profile, cwd: session.cwd, env, title: session.title, settings,
        checkControl: authority => {
          if (state.status !== "running" || !authority.actor || !authority.leaseId) throw new Refusal("control-lost");
          checkControl(authority);
        },
        onThread: id => {
          state = { ...state, nativeSession: { id, source: "protocol" }, capabilities: { terminalSnapshot: 1, inputControl: 1, nativeUi: "opencode" } };
          persist();
        },
        onExit: () => { nativeRestartHold = false; flushHeldExit?.(); child?.kill("SIGTERM"); },
        onSignal: signal => { record(signal, "protocol"); return attention.prompt?.id; },
        onUsage: usage => { append("usage", { ...usage }); },
        record: method => { append("input-intent", { op: "native", method }); },
      });
      env.OPENCODE_SERVER_PASSWORD = native.observerToken;
      env.OPENCODE_SERVER_USERNAME = "infinite";
      launch = { command: profile.command, args: [...profile.args, ...(settings.pure ? ["--pure"] : []), "attach", native.url, "--session", native.info().sessionId, "--dir", session.cwd] };
    }
    if (provider === "antigravity" && session.team?.role === "mission-coordinator" && !/(^|\/)sudo$/.test(profile.command))
      assertAntigravityMissionHome(env);
    for (const credential of sessionCredentials(env)) issuedCredentials.add(credential);
    let tails: ReturnType<typeof ptyTails> | undefined;
    const output = (data: string) => {
      const arrivedAt = Date.now();
      pending += data;
      if (display && terminal) try {
        telemetry.output(data);
        display.snapshots.observe(data);
        terminal.write(data, () => {
          if (state.status === "running") screenActivity.noteRenderedOutput(screen().split("\n"), provider, arrivedAt);
        });
      } catch {
        recordingFailure();
      }
      const flushed = pending.length >= 256 * 1024;
      if (flushed) try { flush(); } catch { return true; }
      if (!flushTimer) flushTimer = setTimeout(() => {
        try { flush(); } catch { return; }
        terminal?.write("", checkScreen);
      }, 40);
      return flushed;
    };
    const finalDrain = async () => {
      try {
        if (remote || !hookServer || !transcriptWatch.reading) return;
        const launch = drainLaunch(profile, relayPath);
        if (!launch) return;
        const drainEnv: Record<string, string> = {};
        for (const name of ["PATH", "HOME"]) {
          const value = process.env[name];
          if (value !== undefined) drainEnv[name] = value;
        }
        drainEnv.INFINITE_HOOK_URL = hookServer.url;
        drainEnv.INFINITE_HOOK_TOKEN = hookToken;
        drainOpen = true;
        try { await runFinalDrain(launch, drainEnv); } finally { drainOpen = false; }
      } catch {}
    };
    const exited = (exitCode: number, forced = false, remoteExit?: SpriteExit, processExit?: HeadlessExit) => {
      if (state.status === "exited" || (state.status === "recording-error" && state.exitCode !== undefined)) return;
      clearTimeout(haltDetachTimer);
      haltDetachTimer = undefined;
      try {
        if (streamStopped && state.status !== "recording-error") permissionChannel?.retire("stopped");
        if (state.status !== "recording-error" && permissionChannel?.exited(exitCode)) return;
        native?.stop();
        void hybrid?.close().catch(() => {}); executor?.close();
        flush();
        controller = null;
        const tail = tails?.marker(forced && !(child instanceof SpritePty) ? child : undefined)
          ?? (processExit?.outputTailIncomplete || remoteExit?.lost || remoteExit?.tailComplete === false ? { outputTailIncomplete: true as const } : {});
        state = { ...state, status: workerLifecycle.transition(state.status, "exited"), exitCode, control: null, ...tail };
        publish(applyLifecycle(attention, "exited", new Date().toISOString()));
        if (!recovery?.recordedExit) append("lifecycle", {
          status: "exited", ...tail, ...(remoteExit ?? { exitCode }),
          ...(remoteExit?.watchdog ? { watchdogExpired: true } : {}),
          ...(processExit ? { signal: processExit.signal, oversizedLines: stream?.oversizedLines } : {}),
        });
        signalIndex?.checkpoint(journal.seq);
        persist();
      } catch {
        recordingFailure();
        controller = null;
        state = { ...state, exitCode, control: null };
        try { persist(); } catch {}
      }
      void (async () => {
        await finalDrain();
        try {
          if (!structured) telemetry.finish();
          signalIndex?.checkpoint(journal.seq);
          persist();
        } catch {}
        const finish = () => { if (handoffStopping) setTimeout(finish, 100); else void exitWorker(0); };
        setTimeout(finish, 1500);
      })();
    };
    if (structured) {
      env.TERM = "dumb";
      const run = (command: typeof launch) => {
        stream = new HeadlessProcessRuntime({
          command: command.command, args: command.args, cwd: session.cwd, env, protocol: structured.protocol,
          provider, model: session.teamModelProfile?.model ?? session.model, onOutput: output,
          allowPromptSignals: false,
          onSignal: signal => { flush(); record(signal, "protocol"); persist(); },
          onMessage: message => { flush(); recordMessages([message]); },
          onUsage: usage => { flush(); append("usage", { ...usage }); },
          onExit: exit => exited(exit.exitCode, false, undefined, exit),
        });
        if (!stream.pid) return;
        state = { ...state, status: workerLifecycle.transition(state.status, "running"), pid: stream.pid };
        append("lifecycle", { status: "running", pid: stream.pid });
        persist();
      };
      resumeProvider = id => run(localLaunch(headlessResumeProfile(profile, id), ""));
      endSession = () => exited(0, true);
      for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
        process.on(signal, () => { stopStream(); if (permissionChannel?.waiting()) permissionChannel.retire("stopped"); });
      process.on("uncaughtException", fatalExit);
      process.on("unhandledRejection", fatalExit);
      run(launch);
      return;
    }
    if (!display || !terminal) throw new Error("The terminal is unavailable");
    const { spawn } = display;
    const spawnPty: typeof spawn = (file, args, options) => {
      try {
        return spawn(file, args, options);
      } catch (error) {
        const message = describePtySpawnError(error);
        if (error instanceof Error && message === error.message) throw error;
        throw new Error(message, { cause: error });
      }
    };
    const sprite = remote ? await attachSprite(config, {
      dir, journal, inputs, hooks: hooks!, channelRun: () => permissionChannel?.run, recovery, terminal, terminalBarrier,
      state: () => state, append, flush, checkScreen, persist, recordingFailure, publish, exit: exitWorker,
      isHalted: () => haltRequested,
      checkpoint: () => { spriteJournalSeq = journal.seq; },
      offline: at => { spriteOfflineAt = at; if (at === undefined) resumingSprite = false; },
    }) : undefined;
    child = sprite ?? spawnPty(launch.command, launch.args, {
      cwd: session.cwd, env, cols: terminal.cols, rows: terminal.rows, name: "xterm-256color",
    });
    const identity = sprite ? { spriteEpoch: config.sprite!.epoch, spriteOutSeq: config.sprite!.outFrom ?? 0 } : { pid: child.pid };
    state = {
      ...state, status: workerLifecycle.transition(state.status, "running"), ...identity,
      ...(haltRequested && sprite ? { spriteHaltRequested: true as const } : {}),
      terminalSize: { cols: terminal.cols, rows: terminal.rows },
    };
    publish(attention);
    if (!recovery?.recordedRunning) {
      const runningEvent = journal.append("lifecycle", { status: "running", ...identity, cols: terminal.cols, rows: terminal.rows });
      sizeIndex.append(runningEvent.seq, { cols: terminal.cols, rows: terminal.rows });
    }
    persist();
    if (haltRequested && child instanceof SpritePty) armSpriteHalt(child);
    const onData = (data: string) => terminalBarrier.dispatch(() => output(data), Buffer.byteLength(data, "utf8"));
    child.onData(onData);
    tails = child instanceof SpritePty ? undefined : ptyTails(child, onData);
    flushHeldExit = () => { if (heldExit && child && heldExit.pty === child) { const exit = heldExit; heldExit = undefined; terminalBarrier.dispatch(() => exited(exit.exitCode)); } };
    const bindExit = (pty: typeof child) => ({ exitCode }: { exitCode: number }) => {
      if (pty !== child) return;
      if (nativeRestartHold) { heldExit = { pty: pty!, exitCode }; return; }
      terminalBarrier.dispatch(() => exited(exitCode));
    };
    if (child instanceof SpritePty) child.onExit(exit => terminalBarrier.dispatch(() => exited(exit.exitCode, false, exit)));
    else child.onExit(bindExit(child));
    const swapLocalPty = (command: string, args: string[], nextStatus: typeof state.status, lifecycleExtra: Record<string, unknown>, killPrevious = false) => {
      const previous = child;
      const pty = spawnPty(command, args, { cwd: session.cwd, env, cols: terminal.cols, rows: terminal.rows, name: "xterm-256color" });
      child = pty; heldExit = undefined;
      if (killPrevious) previous?.kill("SIGTERM");
      state = { ...state, status: nextStatus, pid: pty.pid };
      const ev = append("lifecycle", { status: "running", pid: pty.pid, cols: terminal.cols, rows: terminal.rows, ...lifecycleExtra });
      sizeIndex.append(ev.seq, { cols: terminal.cols, rows: terminal.rows });
      persist();
      pty.onData(onData);
      tails?.track(pty);
      pty.onExit(bindExit(pty));
    };
    restartNativeObserver = restoredThreadId => {
      if (!native) return;
      const args = [...profile.args, "--remote", native.url, "--remote-auth-token-env", "INFINITE_NATIVE_TOKEN",
        ...nativeCodexObserverArgs(session.nativeArgs ?? [], config.prompt, Boolean(session.workspace), restoredThreadId)];
      swapLocalPty(profile.command, args, workerLifecycle.transition(state.status, "running"), { providerRestarted: true }, true);
    };
    resumeProvider = nativeSessionId => {
      const nextStatus = workerLifecycle.transition(state.status, "running");
      const resume = headlessResumeProfile(profile, nativeSessionId);
      if (sprite) {
        sprite.relaunch(spriteArgv(provider, resume, "", session.team!, config.attention.hooks, permissionChannel!.run, config.codeMode));
        state.status = nextStatus;
        delete state.spritePid;
        append("lifecycle", { status: "running", permissionChannel: { event: "resumed" } });
        persist();
        return;
      }
      const next = localLaunch(resume, "");
      swapLocalPty(next.command, next.args, nextStatus, { permissionChannel: { event: "resumed" } });
    };
    endSession = () => { nativeRestartHold = false; terminalBarrier.dispatch(() => exited(0, true)); };
  } catch (error) {
    if (session.runtime?.transport === "sprite") {
      try { append("lifecycle", { status: "unavailable", error: "Sprite attachment failed" }); persist(); } catch {}
      return void exitWorker(1);
    }
    if (stream) await stream.stop(0);
    if (structured && state.status === "recording-error") return void exitWorker(1);
    try { child?.kill("SIGTERM"); } catch {}
    if (state.status !== "recording-error" && state.status !== "exited") {
      state = { ...state, status: workerLifecycle.transition(state.status, "exited"), exitCode: 1 };
      publish(applyLifecycle(attention, "exited", new Date().toISOString()));
    }
    try { journal.append("lifecycle", { status: "exited", error: (error as Error).message }); signalIndex?.checkpoint(journal.seq); persist(); } catch {}
    void exitWorker(1);
  }
});
