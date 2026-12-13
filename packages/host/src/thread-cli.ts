import { randomUUID } from "node:crypto";
import { HttpError, type ClientApi } from "./client-api.js";
import { captureWorkspaceGitBundle } from "./handoff-git.js";
import type { Provider, Session, WorkerState } from "./types.js";
import { ACCOUNT_ID_REGEX } from "./wave-p0-types.js";
import {
  EFFORT_LEVELS,
  type EffortLevel,
  type ExecutionLocation,
  type Thread,
  type ThreadMoveReceipt,
  type ThreadSwitchRequest,
  type ThreadSwitchResponse,
  type WorkspaceGitBundlePayload,
} from "./wave-p1-types.js";

type Options = Record<string, string | boolean>;

const PROVIDERS = new Set<Provider>(["claude", "codex", "grok", "opencode", "antigravity", "demo"]);
const EFFORTS = new Set<EffortLevel>(EFFORT_LEVELS);
const LOCATIONS = new Set<ExecutionLocation>(["cloud", "laptop", "sprite"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();

const MOVE_USAGE = "Usage: infinite move [SESSION_OR_THREAD_ID] --to cloud|laptop|sprite [--project ID] [--prompt TEXT] [--json]";
const THREAD_USAGE = "Usage: infinite thread list [--json] | thread show <ID> [--json] | thread switch <ID> [--provider P] [--account A] [--instance I] [--model M] [--effort low|medium|high|xhigh] [--sprite|--cloud|--laptop] [--prompt TEXT] [--json]";

export async function captureLocalGitBundle(cwd: string): Promise<{ gitPayload: WorkspaceGitBundlePayload; casBlobs: Record<string, string> } | undefined> {
  try {
    const captured = await captureWorkspaceGitBundle(cwd);
    return { gitPayload: captured.payload, casBlobs: captured.casBlobs };
  } catch {
    return undefined;
  }
}

export function parseMoveArgs(
  positional: readonly string[],
  options: Options,
): { targetId?: string; targetLocation: ExecutionLocation; projectId?: string; resumePrompt?: string; json: boolean } {
  if (positional.length > 1) throw new Error(MOVE_USAGE);
  const rawTo = typeof options["--to"] === "string" ? options["--to"].trim().toLowerCase() : "";
  if (!LOCATIONS.has(rawTo as ExecutionLocation)) throw new Error(MOVE_USAGE);
  const projectId = typeof options["--project"] === "string" && options["--project"].trim() ? options["--project"].trim() : undefined;
  const resumePrompt = typeof options["--prompt"] === "string" && options["--prompt"].trim() ? options["--prompt"].trim() : undefined;
  return {
    ...(positional[0] ? { targetId: positional[0] } : {}),
    targetLocation: rawTo as ExecutionLocation,
    ...(projectId ? { projectId } : {}),
    ...(resumePrompt ? { resumePrompt } : {}),
    json: options["--json"] === true,
  };
}

export function formatMoveReceiptLines(receipt: ThreadMoveReceipt): string[] {
  const lines = [
    `Thread moved: ${clean(receipt.sourceThreadId)} -> ${clean(receipt.targetThreadId)}`,
    `Target session: ${clean(receipt.targetSessionId)}`,
    `Target cwd: ${clean(receipt.targetCwd)}${receipt.detachedWorktree ? " (detached worktree)" : ""}`,
  ];
  for (const entry of receipt.milestones) {
    lines.push(`[host receipt] ${clean(entry.milestone)} · ${clean(entry.at)}`);
  }
  if (!receipt.milestones.length) {
    lines.push(`[host receipt] move ${receipt.completed ? "completed" : "pending"}`);
  }
  return lines;
}

export async function handleMoveClientCommand(
  positional: readonly string[],
  options: Options,
  api: ClientApi,
): Promise<boolean> {
  const parsed = parseMoveArgs(positional, options);
  const [sessionsReply, threadsReply] = await Promise.all([
    api.json<{ sessions: (Session & Partial<WorkerState>)[] }>("/sessions").catch(error => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }),
    api.json<{ threads: Thread[] } | Thread[]>("/threads").catch(error => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }),
  ]);
  const sessions = sessionsReply?.sessions ?? [];
  const threads = threadsReply ? (Array.isArray(threadsReply) ? threadsReply : (threadsReply.threads ?? [])) : [];

  let endpoint: string | undefined;
  let sourceLocation: ExecutionLocation | undefined;
  let localCwd: string | undefined;

  if (parsed.targetId) {
    const exactSession = sessions.find(item => item.id === parsed.targetId);
    const prefixSessions = exactSession ? [exactSession] : sessions.filter(item => item.id.startsWith(parsed.targetId!));
    const exactThread = threads.find(item => item.id === parsed.targetId);
    const prefixThreads = exactThread ? [exactThread] : threads.filter(item => item.id.startsWith(parsed.targetId!));

    if (prefixSessions.length > 1 || prefixThreads.length > 1) {
      throw new Error("Session or thread prefix is ambiguous; provide a longer ID.");
    }
    if (prefixSessions.length === 1) {
      const target = prefixSessions[0]!;
      endpoint = `/sessions/${encodeURIComponent(target.id)}/move`;
      sourceLocation = target.execution?.location ?? target.executionLocation;
      localCwd = target.workspace?.cwd;
    } else if (prefixThreads.length === 1) {
      const target = prefixThreads[0]!;
      endpoint = `/threads/${encodeURIComponent(target.id)}/move`;
      sourceLocation = target.currentSelection.executionLocation;
    } else if (sessionsReply === null && threadsReply === null) {
      endpoint = `/sessions/${encodeURIComponent(parsed.targetId)}/move`;
    } else {
      throw new Error(`Session or thread "${clean(parsed.targetId)}" was not found.`);
    }
  } else {
    const filteredSessions = sessions.filter(item =>
      (!parsed.projectId || item.projectId === parsed.projectId) &&
      (item.status === "running" || item.status === "starting"),
    );
    if (filteredSessions.length === 1) {
      const target = filteredSessions[0]!;
      endpoint = `/sessions/${encodeURIComponent(target.id)}/move`;
      sourceLocation = target.execution?.location ?? target.executionLocation;
      localCwd = target.workspace?.cwd;
    } else {
      const filteredThreads = threads.filter(item => !parsed.projectId || item.projectId === parsed.projectId);
      if (filteredThreads.length === 1) {
        const target = filteredThreads[0]!;
        endpoint = `/threads/${encodeURIComponent(target.id)}/move`;
        sourceLocation = target.currentSelection.executionLocation;
      } else {
        throw new Error("Provide a session or thread ID, or ensure exactly one active session matches.");
      }
    }
  }

  const captured = sourceLocation === "laptop" ? await captureLocalGitBundle(localCwd ?? process.cwd()) : undefined;
  const body = {
    requestId: randomUUID(),
    targetLocation: parsed.targetLocation,
    ...(parsed.resumePrompt ? { resumePrompt: parsed.resumePrompt } : {}),
    ...(captured ? { gitPayload: captured.gitPayload, casBlobs: captured.casBlobs } : {}),
  };

  let receipt: ThreadMoveReceipt;
  try {
    receipt = await api.json<ThreadMoveReceipt>(endpoint, body, undefined, undefined, "POST", 120000);
  } catch (error) {
    if (
      parsed.targetId &&
      sessionsReply === null &&
      threadsReply === null &&
      error instanceof HttpError &&
      error.status === 404 &&
      endpoint.startsWith("/sessions/")
    ) {
      receipt = await api.json<ThreadMoveReceipt>(
        `/threads/${encodeURIComponent(parsed.targetId)}/move`,
        body,
        undefined,
        undefined,
        "POST",
        120000,
      );
    } else {
      throw error;
    }
  }

  if (parsed.json) console.log(JSON.stringify(receipt, null, 2));
  else for (const line of formatMoveReceiptLines(receipt)) console.log(line);
  return true;
}

export function parseThreadSwitchArgs(
  threadId: string,
  options: Options,
): ThreadSwitchRequest {
  if (!threadId) throw new Error(THREAD_USAGE);
  const locationCount = [options["--sprite"], options["--cloud"], options["--laptop"]].filter(Boolean).length;
  if (locationCount > 1) {
    throw new Error("Choose one execution location: --cloud, --laptop, or --sprite.");
  }
  const executionLocation: ExecutionLocation | undefined = options["--sprite"]
    ? "sprite"
    : options["--cloud"]
      ? "cloud"
      : options["--laptop"]
        ? "laptop"
        : undefined;

  let provider: Provider | undefined;
  if (options["--provider"] !== undefined) {
    const raw = String(options["--provider"]).trim().toLowerCase();
    if (!PROVIDERS.has(raw as Provider)) {
      throw new Error(`Unsupported provider "${clean(raw)}".`);
    }
    provider = raw as Provider;
  }

  let accountId: string | undefined;
  if (options["--account"] !== undefined) {
    const raw = String(options["--account"]).trim().toLowerCase();
    if (!ACCOUNT_ID_REGEX.test(raw)) throw new Error(`Invalid account ID "${clean(raw)}".`);
    accountId = raw;
  }

  let providerInstanceId: string | undefined;
  if (options["--instance"] !== undefined) {
    const raw = String(options["--instance"]).trim().toLowerCase();
    if (!ACCOUNT_ID_REGEX.test(raw)) throw new Error(`Invalid provider instance ID "${clean(raw)}".`);
    providerInstanceId = raw;
  }

  let model: string | undefined;
  if (options["--model"] !== undefined) {
    const raw = String(options["--model"]).trim();
    if (!raw || raw.length > 120) throw new Error("--model takes 1 to 120 characters.");
    model = raw;
  }

  let effort: EffortLevel | undefined;
  if (options["--effort"] !== undefined) {
    const raw = String(options["--effort"]).trim().toLowerCase();
    if (!EFFORTS.has(raw as EffortLevel)) {
      throw new Error(`Invalid effort "${clean(raw)}". Choose low, medium, high, or xhigh.`);
    }
    effort = raw as EffortLevel;
  }

  let prompt: string | undefined;
  if (options["--prompt"] !== undefined) {
    const raw = String(options["--prompt"]);
    if (raw.length > 24000) throw new Error("--prompt must be at most 24000 characters.");
    prompt = raw;
  }

  if (!provider && !accountId && !providerInstanceId && !model && !effort && !executionLocation && prompt === undefined) {
    throw new Error(THREAD_USAGE);
  }

  return {
    requestId: typeof options["--request-id"] === "string" && options["--request-id"] ? options["--request-id"] : randomUUID(),
    ...(provider ? { provider } : {}),
    ...(accountId ? { accountId } : {}),
    ...(providerInstanceId ? { providerInstanceId } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(executionLocation ? { executionLocation } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

async function resolveThreadId(api: ClientApi, requested: string): Promise<string> {
  if (UUID_RE.test(requested)) return requested;
  const reply = await api.json<{ threads: Thread[] } | Thread[]>("/threads");
  const threads = Array.isArray(reply) ? reply : (reply.threads ?? []);
  const exact = threads.find(item => item.id === requested);
  if (exact) return exact.id;
  const prefix = threads.filter(item => item.id.startsWith(requested));
  if (prefix.length === 1) return prefix[0]!.id;
  if (prefix.length > 1) throw new Error(`Thread prefix "${clean(requested)}" is ambiguous.`);
  throw new Error(`Thread "${clean(requested)}" was not found.`);
}

export function formatThreadListLines(threads: readonly Thread[]): string[] {
  if (!threads.length) return ["No threads found."];
  return threads.map(item => {
    const sel = item.currentSelection;
    const loc = sel.executionLocation ?? "cloud";
    const extras = [
      `session ${item.activeSessionId.slice(0, 8)}`,
      `${item.turns.length} turns`,
      sel.accountId ? `account ${clean(sel.accountId)}` : "",
      sel.model ? `model ${clean(sel.model)}` : "",
      sel.effort ? `effort ${clean(sel.effort)}` : "",
      sel.spriteName ? `sprite ${clean(sel.spriteName)}` : "",
    ].filter(Boolean).join(" · ");
    return `${item.id}  ${sel.provider.padEnd(11)}  ${loc.padEnd(6)}  ${clean(item.title)}  · ${extras}`;
  });
}

export function formatThreadShowLines(thread: Thread): string[] {
  const sel = thread.currentSelection;
  const selectionParts = [
    sel.provider,
    sel.executionLocation ?? "cloud",
    sel.accountId ? `account ${clean(sel.accountId)}` : "",
    sel.providerInstanceId ? `instance ${clean(sel.providerInstanceId)}` : "",
    sel.model ? `model ${clean(sel.model)}` : "",
    sel.effort ? `effort ${clean(sel.effort)}` : "",
    sel.spriteName ? `sprite ${clean(sel.spriteName)}` : "",
  ].filter(Boolean).join(" · ");
  const lines = [
    `Thread ${clean(thread.id)} · ${clean(thread.title)}`,
    `Selection: ${selectionParts}`,
    `Active session: ${clean(thread.activeSessionId)} · project ${clean(thread.projectId)} · cwd ${clean(thread.cwd)}`,
    `Turns: ${thread.turns.length} · handoffs: ${thread.handoffs.length}`,
  ];
  if (thread.objectiveHeader.objective) {
    lines.push(`Objective: ${clean(thread.objectiveHeader.objective)}`);
  }
  for (const receipt of thread.receipts.slice(-6)) {
    lines.push(`[host receipt] ${clean(receipt.kind)} · ${clean(receipt.summary)} · ${clean(receipt.at)}`);
  }
  return lines;
}

export function formatThreadSwitchLines(response: ThreadSwitchResponse): string[] {
  const lines = [
    `[host receipt] ${clean(response.receipt.summary)}`,
    `Thread ${clean(response.thread.id)} · active session ${clean(response.activeSessionId)} (from ${clean(response.previousSessionId)}) · mode ${clean(response.resumedMode)}`,
  ];
  if (response.handoff) {
    lines.push(
      `Context handoff: ${clean(response.handoff.mode)} · ${response.handoff.includedTurnIndices.length} turns (${response.handoff.omittedTurnCount} omitted)`,
    );
  }
  return lines;
}

export async function handleThreadClientCommand(
  positional: readonly string[],
  options: Options,
  api: ClientApi,
): Promise<boolean> {
  const sub = positional[0];
  const json = options["--json"] === true;

  if (sub === "list") {
    if (positional.length !== 1) throw new Error(THREAD_USAGE);
    const reply = await api.json<{ threads: Thread[] } | Thread[]>("/threads");
    const threads = Array.isArray(reply) ? reply : (reply.threads ?? []);
    if (json) console.log(JSON.stringify(reply, null, 2));
    else for (const line of formatThreadListLines(threads)) console.log(line);
    return true;
  }

  if (sub === "show") {
    if (positional.length !== 2 || !positional[1]) throw new Error(THREAD_USAGE);
    const id = await resolveThreadId(api, positional[1]);
    const thread = await api.json<Thread>(`/threads/${encodeURIComponent(id)}`);
    if (json) console.log(JSON.stringify(thread, null, 2));
    else for (const line of formatThreadShowLines(thread)) console.log(line);
    return true;
  }

  if (sub === "switch") {
    if (positional.length !== 2 || !positional[1]) throw new Error(THREAD_USAGE);
    const body = parseThreadSwitchArgs(positional[1], options);
    const id = await resolveThreadId(api, positional[1]);
    const response = await api.json<ThreadSwitchResponse>(
      `/threads/${encodeURIComponent(id)}/switch`,
      body,
      undefined,
      undefined,
      "POST",
    );
    if (json) console.log(JSON.stringify(response, null, 2));
    else for (const line of formatThreadSwitchLines(response)) console.log(line);
    return true;
  }

  throw new Error(THREAD_USAGE);
}
