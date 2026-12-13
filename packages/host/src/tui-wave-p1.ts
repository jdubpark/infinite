import { randomUUID } from "node:crypto";
import { HttpError, type ClientApi } from "./client-api.js";
import { appendTuiCells, cleanTuiText, isProvider, shortTuiId, tuiCell } from "./tui-helpers.js";
import { selectedProjectOf } from "./tui-project-helpers.js";
import type { TuiPendingMutation, TuiProvider, TuiState, TuiTaskFocus } from "./tui-types.js";
import { ACCOUNT_ID_REGEX, type ProviderAccountsResponse } from "./wave-p0-types.js";
import {
  EFFORT_LEVELS,
  type EffortLevel,
  type ExecutionLocation,
  type FollowUpItem,
  type FollowUpQueueState,
  type SoloSpriteBudgetStatus,
  type SoloSpriteRecord,
  type Thread,
  type ThreadMoveReceipt,
  type ThreadSwitchResponse,
} from "./wave-p1-types.js";

const EXECUTION_LOCATIONS = new Set<ExecutionLocation>(["cloud", "laptop", "sprite"]);
const EFFORT_SET = new Set<string>(EFFORT_LEVELS);

function isEndpointUnavailable(error: unknown): boolean {
  return error instanceof HttpError && (error.status === 404 || error.status === 403);
}

function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping) current += "\\";
  if (quote) throw new Error("Unclosed quote in command arguments.");
  if (current) tokens.push(current);
  return tokens;
}

function parseEffort(value: string): EffortLevel {
  const normalized = value.trim().toLowerCase();
  if (!EFFORT_SET.has(normalized)) {
    throw new Error(`Invalid effort "${cleanTuiText(value)}". Choose one of: ${EFFORT_LEVELS.join(", ")}.`);
  }
  return normalized as EffortLevel;
}

function parseLocation(value: string): ExecutionLocation {
  const normalized = value.trim().toLowerCase();
  if (!EXECUTION_LOCATIONS.has(normalized as ExecutionLocation)) {
    throw new Error(`Invalid location "${cleanTuiText(value)}". Choose one of: cloud, laptop, sprite.`);
  }
  return normalized as ExecutionLocation;
}

export interface ParsedWaveP1SessionArgs {
  executionLocation?: ExecutionLocation;
  model?: string;
  effort?: EffortLevel;
  remainingArg: string;
}

export function parseWaveP1SessionArgs(rawArg: string): ParsedWaveP1SessionArgs {
  const tokens = rawArg.trim() ? rawArg.trim().split(/\s+/) : [];
  let executionLocation: ExecutionLocation | undefined;
  let model: string | undefined;
  let effort: EffortLevel | undefined;
  const kept: string[] = [];
  let pastBoundary = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (pastBoundary) {
      kept.push(token);
      continue;
    }
    if (token === "--") {
      pastBoundary = true;
      kept.push(token);
      continue;
    }
    if (token === "--sprite" || token === "--cloud") {
      const nextLoc: ExecutionLocation = token === "--sprite" ? "sprite" : "cloud";
      if (executionLocation && executionLocation !== nextLoc) {
        throw new Error("Choose either --sprite or --cloud.");
      }
      executionLocation = nextLoc;
      continue;
    }
    if (token === "--model" || token.startsWith("--model=")) {
      const value = token === "--model" ? tokens[++i] : token.slice("--model=".length);
      if (!value) throw new Error("Usage: /session ... --model <model-id>");
      model = value;
      continue;
    }
    if (token === "--effort" || token.startsWith("--effort=")) {
      const value = token === "--effort" ? tokens[++i] : token.slice("--effort=".length);
      if (!value) throw new Error("Usage: /session ... --effort <low|medium|high|xhigh>");
      effort = parseEffort(value);
      continue;
    }
    kept.push(token);
  }

  return {
    ...(executionLocation ? { executionLocation } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    remainingArg: kept.join(" "),
  };
}

export function enrichSessionLaunchMutation(
  mutation: TuiPendingMutation,
  state: TuiState,
  overrides?: { executionLocation?: ExecutionLocation; model?: string; effort?: EffortLevel },
): TuiPendingMutation {
  if (mutation.endpoint !== "/sessions" || !mutation.body || typeof mutation.body !== "object") {
    return mutation;
  }
  const body = mutation.body as Record<string, unknown>;
  const executionLocation = overrides?.executionLocation ?? state.defaultExecutionLocation;
  return {
    ...mutation,
    body: {
      ...body,
      ...(executionLocation ? { executionLocation } : {}),
      ...(overrides?.model ? { model: overrides.model } : {}),
      ...(overrides?.effort ? { effort: overrides.effort } : {}),
    },
  };
}

export interface ParsedSwitchArgs {
  provider?: TuiProvider;
  accountId?: string;
  providerInstanceId?: string;
  model?: string;
  effort?: EffortLevel;
  executionLocation?: ExecutionLocation;
  prompt?: string;
}

export function parseSwitchArgs(rawArg: string, providerAccounts?: ProviderAccountsResponse): ParsedSwitchArgs {
  const tokens = tokenizeArgs(rawArg.trim());
  if (!tokens.length) {
    throw new Error("Usage: /switch <provider> [accountOrInstance] [--model M] [--effort E]");
  }
  let provider: TuiProvider | undefined;
  let accountId: string | undefined;
  let providerInstanceId: string | undefined;
  let model: string | undefined;
  let effort: EffortLevel | undefined;
  let executionLocation: ExecutionLocation | undefined;
  let prompt: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--model" || token.startsWith("--model=")) {
      const value = token === "--model" ? tokens[++i] : token.slice("--model=".length);
      if (!value || value.length > 120) throw new Error("Usage: /switch ... --model <model-id>");
      model = value;
      continue;
    }
    if (token === "--effort" || token.startsWith("--effort=")) {
      const value = token === "--effort" ? tokens[++i] : token.slice("--effort=".length);
      if (!value) throw new Error("Usage: /switch ... --effort <low|medium|high|xhigh>");
      effort = parseEffort(value);
      continue;
    }
    if (token === "--account" || token.startsWith("--account=")) {
      const value = (token === "--account" ? tokens[++i] : token.slice("--account=".length))?.toLowerCase();
      if (!value || !ACCOUNT_ID_REGEX.test(value)) throw new Error("Invalid account ID.");
      accountId = value;
      continue;
    }
    if (token === "--instance" || token.startsWith("--instance=")) {
      const value = (token === "--instance" ? tokens[++i] : token.slice("--instance=".length))?.toLowerCase();
      if (!value || !ACCOUNT_ID_REGEX.test(value)) throw new Error("Invalid provider instance ID.");
      providerInstanceId = value;
      continue;
    }
    if (token === "--sprite" || token === "--cloud" || token === "--laptop") {
      const loc: ExecutionLocation = token === "--sprite" ? "sprite" : token === "--cloud" ? "cloud" : "laptop";
      if (executionLocation && executionLocation !== loc) {
        throw new Error("Choose one execution location: --cloud, --laptop, or --sprite.");
      }
      executionLocation = loc;
      continue;
    }
    if (token === "--prompt" || token.startsWith("--prompt=")) {
      const value = token === "--prompt" ? tokens[++i] : token.slice("--prompt=".length);
      if (value === undefined) throw new Error("Usage: /switch ... --prompt <text>");
      prompt = value;
      continue;
    }
    if (token.startsWith("--")) {
      throw new Error(`Unknown /switch option: ${cleanTuiText(token)}`);
    }
    positional.push(token);
  }

  if (positional.length > 2) {
    throw new Error("Usage: /switch <provider> [accountOrInstance] [--model M] [--effort E]");
  }
  const first = positional[0]?.toLowerCase();
  let accountOrInstance = positional[1]?.toLowerCase();
  if (first) {
    if (isProvider(first)) {
      provider = first;
    } else if (!accountOrInstance && ACCOUNT_ID_REGEX.test(first)) {
      accountOrInstance = first;
    } else {
      throw new Error("Supported providers: claude, codex, antigravity, opencode, grok, demo.");
    }
  }
  if (accountOrInstance) {
    if (!ACCOUNT_ID_REGEX.test(accountOrInstance)) {
      throw new Error(`Invalid account or instance ID "${cleanTuiText(accountOrInstance)}".`);
    }
    const matchedInstance = providerAccounts?.instances.find(item => item.id === accountOrInstance);
    const matchedAccount = providerAccounts?.accounts.find(item => item.id === accountOrInstance);
    if (matchedInstance) {
      if (provider && matchedInstance.provider !== provider) {
        throw new Error(`Instance "${accountOrInstance}" belongs to ${matchedInstance.provider}, not ${provider}.`);
      }
      provider ??= matchedInstance.provider;
      providerInstanceId ??= matchedInstance.id;
    } else {
      if (matchedAccount && provider && matchedAccount.provider !== provider) {
        throw new Error(`Account "${accountOrInstance}" belongs to ${matchedAccount.provider}, not ${provider}.`);
      }
      if (matchedAccount) provider ??= matchedAccount.provider;
      accountId ??= accountOrInstance;
    }
  }
  if (!provider && !accountId && !providerInstanceId && !model && !effort && !executionLocation) {
    throw new Error("Usage: /switch <provider> [accountOrInstance] [--model M] [--effort E]");
  }
  return {
    ...(provider ? { provider } : {}),
    ...(accountId ? { accountId } : {}),
    ...(providerInstanceId ? { providerInstanceId } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(executionLocation ? { executionLocation } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

export function resolveCurrentSessionId(state: TuiState): string | undefined {
  if (state.focus?.kind === "session") return state.focus.id;
  if (state.selectedSessionId) return state.selectedSessionId;
  if (state.activeThread?.activeSessionId) return state.activeThread.activeSessionId;
  if (state.openPrompt?.kind === "session") return state.openPrompt.sessionId;
  if (state.snapshot.focusedDetail?.kind === "session") return state.snapshot.focusedDetail.session.id;
  if (!state.focus) {
    const standalone = state.snapshot.sessions.filter(
      item => !item.team && !item.managedBy && (item.status === "running" || item.status === "starting"),
    );
    if (standalone.length === 1) return standalone[0]!.id;
  }
  return undefined;
}

async function resolveCurrentThreadId(api: ClientApi, state: TuiState, signal?: AbortSignal): Promise<string> {
  const sessionId = resolveCurrentSessionId(state);
  if (
    state.activeThread?.id &&
    (!sessionId ||
      state.activeThread.activeSessionId === sessionId ||
      state.activeThread.sessionIds.includes(sessionId))
  ) {
    return state.activeThread.id;
  }
  if (state.snapshot.focusedDetail?.kind === "session" && state.snapshot.focusedDetail.session.threadId) {
    if (!sessionId || state.snapshot.focusedDetail.session.id === sessionId) {
      return state.snapshot.focusedDetail.session.threadId;
    }
  }
  if (sessionId) {
    const fromSnapshot = state.snapshot.sessions.find(item => item.id === sessionId);
    if (fromSnapshot?.threadId) return fromSnapshot.threadId;
    const fetchedSession = await api
      .json<{ threadId?: string }>(`/sessions/${encodeURIComponent(sessionId)}`, undefined, signal)
      .catch(() => undefined);
    if (fetchedSession?.threadId) return fetchedSession.threadId;
  }
  const threadsReply = await api
    .json<{ threads: Thread[] } | Thread[]>("/threads", undefined, signal)
    .catch(() => ({ threads: [] as Thread[] }));
  const threads = Array.isArray(threadsReply) ? threadsReply : (threadsReply.threads ?? []);
  if (sessionId) {
    const matched = threads.find(t => t.activeSessionId === sessionId || t.sessionIds.includes(sessionId));
    if (matched) return matched.id;
  } else if (threads.length === 1) {
    return threads[0]!.id;
  }
  throw new Error("No active thread found. Focus a session on a thread before switching.");
}

function projectLabelForThread(state: TuiState, thread: Thread): string {
  const matched = state.snapshot.projects.find(
    item => item.checkoutId === thread.projectId || item.repoProjectId === thread.projectId || item.groupId === thread.projectId,
  );
  return matched?.checkoutName ?? matched?.repoName ?? selectedProjectOf(state)?.repoName ?? thread.projectId;
}

function applyThreadSwitchState(
  state: TuiState,
  response: ThreadSwitchResponse,
  commandLabel: string,
): TuiState {
  const projectLabel = state.focus?.projectLabel ?? projectLabelForThread(state, response.thread);
  const nextFocus: TuiTaskFocus = {
    kind: "session",
    id: response.activeSessionId,
    title: cleanTuiText(response.thread.title) || `session ${shortTuiId(response.activeSessionId)}`,
    projectLabel,
  };
  const lines = [
    `Thread ${shortTuiId(response.thread.id)} · session ${shortTuiId(response.activeSessionId)} (from ${shortTuiId(response.previousSessionId)}) · mode ${response.resumedMode}`,
    ...(response.thread.currentSelection.model ? [`Model: ${response.thread.currentSelection.model}`] : []),
    ...(response.thread.currentSelection.effort ? [`Effort: ${response.thread.currentSelection.effort}`] : []),
    ...(response.handoff
      ? [`Context handoff: ${response.handoff.mode} · ${response.handoff.includedTurnIndices.length} turns (${response.handoff.omittedTurnCount} omitted)`]
      : []),
  ];
  return appendTuiCells(
    {
      ...state,
      selectedSessionId: response.activeSessionId,
      activeThread: response.thread,
      sessionProvider: response.thread.currentSelection.provider,
      focus: nextFocus,
      openPrompt: null,
      statusNotice: `Switched thread ${shortTuiId(response.thread.id)} -> session ${shortTuiId(response.activeSessionId)}.`,
    },
    [
      tuiCell("owner-input", commandLabel),
      tuiCell("host-receipt", response.receipt.summary, lines, `session:${response.activeSessionId}`),
    ],
  );
}

function parseFollowUpPayload(
  payload: unknown,
  fallbackItems: readonly FollowUpItem[] = [],
): { items: FollowUpItem[]; pausedReason?: string; item?: FollowUpItem } {
  if (!payload || typeof payload !== "object") {
    return { items: [...fallbackItems] };
  }
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.items)) {
    const queue = record as unknown as FollowUpQueueState;
    return {
      items: queue.items,
      pausedReason: queue.paused ? (queue.pauseReason ?? "paused") : undefined,
    };
  }
  if (record.queue && typeof record.queue === "object") {
    const queue = record.queue as FollowUpQueueState;
    const item = record.item && typeof record.item === "object" ? (record.item as FollowUpItem) : undefined;
    return {
      items: Array.isArray(queue.items) ? queue.items : [...fallbackItems],
      pausedReason: queue.paused ? (queue.pauseReason ?? "paused") : undefined,
      ...(item ? { item } : {}),
    };
  }
  if (typeof record.id === "string" && typeof record.text === "string") {
    const item = record as unknown as FollowUpItem;
    const without = fallbackItems.filter(existing => existing.id !== item.id);
    const items = item.status === "cancelled" ? without : [...without, item];
    return { items, item };
  }
  return { items: [...fallbackItems] };
}

function formatFollowUpLines(items: readonly FollowUpItem[], pausedReason?: string): string[] {
  const queued = items.filter(item => item.status === "queued");
  const lines = queued.map((item, idx) => `${idx + 1}. [${item.mode}] ${cleanTuiText(item.text)}`);
  if (pausedReason) lines.push(`Queue paused: ${pausedReason}`);
  return lines.length ? lines : ["No queued follow-ups."];
}

function formatSpriteStatusLines(budget: SoloSpriteBudgetStatus, records: readonly SoloSpriteRecord[] = []): string[] {
  const lines = [
    `Budget: $${budget.currentMonthSpendUsd.toFixed(2)} / $${budget.monthlyCapUsd.toFixed(2)} (${budget.remainingBudgetUsd.toFixed(2)} remaining)`,
    `Sprites: ${budget.activeSprites} active / ${budget.maxConcurrentActive} max · ${budget.sleepingSprites} sleeping (zzz $0/hr) · ${budget.heldRequests} held`,
    `Admission: ${budget.admissionAllowed ? "allowed" : `held (${budget.holdReason ?? "limit"})`}`,
  ];
  for (const sprite of records.slice(0, 6)) {
    lines.push(
      `${cleanTuiText(sprite.spriteName)} · ${sprite.state}${sprite.state === "warm" || sprite.state === "cold" ? " zzz $0/hr" : ""}${sprite.previewUrl ? ` · ${sprite.previewUrl}` : ""}`,
    );
  }
  return lines;
}

async function resolveSpriteIdForPower(api: ClientApi, state: TuiState, explicitId: string | undefined, signal?: AbortSignal): Promise<string> {
  if (explicitId) return explicitId;
  const sessionId = resolveCurrentSessionId(state);
  const focusedSession = state.snapshot.focusedDetail?.kind === "session"
    ? state.snapshot.focusedDetail.session
    : sessionId
      ? state.snapshot.sessions.find(item => item.id === sessionId)
      : undefined;
  const fromSession =
    (focusedSession?.execution?.location === "sprite" ? focusedSession.execution.spriteName : undefined) ??
    focusedSession?.spriteName ??
    state.activeThread?.currentSelection.spriteName;
  if (fromSession) return fromSession;
  const list = await api
    .json<{ sprites?: SoloSpriteRecord[] } | SoloSpriteRecord[]>("/solo-sprites", undefined, signal)
    .catch(() => []);
  const sprites = Array.isArray(list) ? list : (list.sprites ?? []);
  const matched = sessionId ? sprites.find(item => item.sessionId === sessionId) : undefined;
  if (matched) return matched.spriteName || matched.id;
  if (sprites.length === 1) return sprites[0]!.spriteName || sprites[0]!.id;
  throw new Error("Specify a Sprite name or focus an active Sprite session first.");
}

async function handleSpriteCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<TuiState> {
  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  const sub = (tokens[0] ?? "").toLowerCase();

  if (sub === "" || sub === "on" || sub === "off") {
    const nextLocation: ExecutionLocation =
      sub === "on" ? "sprite" : sub === "off" ? "cloud" : state.defaultExecutionLocation === "sprite" ? "cloud" : "sprite";
    const budget = await api.json<SoloSpriteBudgetStatus>("/solo-sprites/status", undefined, signal).catch(() => null);
    const notice = nextLocation === "sprite"
      ? "Solo Sprite sandbox mode enabled for new sessions."
      : "Solo Sprite sandbox mode disabled (new sessions launch in cloud).";
    const lines = budget ? formatSpriteStatusLines(budget) : [];
    return appendTuiCells(
      {
        ...state,
        defaultExecutionLocation: nextLocation,
        ...(budget ? { soloSpriteBudget: budget } : {}),
        statusNotice: notice,
      },
      [tuiCell("owner-input", commandLabel), tuiCell("system-notice", notice, lines)],
    );
  }

  if (sub === "status") {
    const [budget, recordsReply] = await Promise.all([
      api.json<SoloSpriteBudgetStatus>("/solo-sprites/status", undefined, signal),
      api.json<{ sprites?: SoloSpriteRecord[] } | SoloSpriteRecord[]>("/solo-sprites", undefined, signal).catch(() => []),
    ]);
    const records = Array.isArray(recordsReply) ? recordsReply : (recordsReply.sprites ?? []);
    return appendTuiCells(
      {
        ...state,
        soloSpriteBudget: budget,
        statusNotice: `Sprites: ${budget.activeSprites} active · ${budget.sleepingSprites} sleeping · $${budget.remainingBudgetUsd.toFixed(2)} left.`,
      },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", "Solo Sprite budget status", formatSpriteStatusLines(budget, records))],
    );
  }

  if (sub === "sleep" || sub === "wake") {
    const spriteId = await resolveSpriteIdForPower(api, state, tokens[1], signal);
    const result = await api.json<Record<string, unknown>>(
      `/solo-sprites/${encodeURIComponent(spriteId)}/${sub}`,
      { requestId: randomUUID() },
      signal,
      undefined,
      "POST",
    );
    const budget = await api.json<SoloSpriteBudgetStatus>("/solo-sprites/status", undefined, signal).catch(() => state.soloSpriteBudget ?? null);
    const record = result.sprite && typeof result.sprite === "object" ? (result.sprite as SoloSpriteRecord) : (result as Partial<SoloSpriteRecord>);
    const stateText = typeof record.state === "string" ? record.state : sub === "sleep" ? "cold" : "online";
    const headline = sub === "sleep"
      ? `Sprite ${cleanTuiText(spriteId)} slept (${stateText} · zzz $0/hr)`
      : `Sprite ${cleanTuiText(spriteId)} woke (${stateText})`;
    const lines = [
      ...(record.previewUrl ? [`Preview: ${record.previewUrl}`] : []),
      ...(budget ? formatSpriteStatusLines(budget) : []),
    ];
    return appendTuiCells(
      {
        ...state,
        ...(budget ? { soloSpriteBudget: budget } : {}),
        statusNotice: headline,
      },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines)],
    );
  }

  throw new Error("Usage: /sprite [status|on|off|sleep|wake]");
}

async function handleQueueCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<TuiState> {
  const sessionId = resolveCurrentSessionId(state);
  if (!sessionId) throw new Error("Focus a session before managing queued follow-ups.");

  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  const sub = (tokens[0] ?? "").toLowerCase();

  if (!trimmedArg || sub === "list") {
    const queue = await api.json<FollowUpQueueState>(`/sessions/${encodeURIComponent(sessionId)}/followups`, undefined, signal);
    const parsed = parseFollowUpPayload(queue, state.followUps);
    return appendTuiCells(
      {
        ...state,
        followUps: parsed.items,
        followUpsPausedReason: parsed.pausedReason,
        statusNotice: `Follow-up queue (${parsed.items.filter(i => i.status === "queued").length} queued).`,
      },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", `Follow-up queue for session ${shortTuiId(sessionId)}`, formatFollowUpLines(parsed.items, parsed.pausedReason))],
    );
  }

  if (sub === "rm" || sub === "promote") {
    const indexRaw = tokens[1];
    if (!indexRaw || !/^[1-9]\d*$/.test(indexRaw) || tokens.length !== 2) {
      throw new Error(`Usage: /queue ${sub} <n>`);
    }
    const index = Number(indexRaw);
    let currentItems = state.followUps;
    if (!currentItems) {
      const queue = await api.json<FollowUpQueueState>(`/sessions/${encodeURIComponent(sessionId)}/followups`, undefined, signal);
      currentItems = parseFollowUpPayload(queue).items;
    }
    const queued = currentItems.filter(item => item.status === "queued");
    const target = queued[index - 1];
    if (!target) throw new Error(`No queued follow-up at position ${index}.`);

    const response = sub === "rm"
      ? await api.json<unknown>(
          `/sessions/${encodeURIComponent(sessionId)}/followups/${encodeURIComponent(target.id)}`,
          undefined,
          signal,
          undefined,
          "DELETE",
        )
      : await api.json<unknown>(
          `/sessions/${encodeURIComponent(sessionId)}/followups/${encodeURIComponent(target.id)}`,
          { revision: target.revision + 1, mode: "steer", position: 0 },
          signal,
          undefined,
          "PUT",
        );

    const parsed = parseFollowUpPayload(
      response,
      sub === "rm"
        ? currentItems.filter(item => item.id !== target.id)
        : currentItems,
    );
    if (sub === "promote") {
      const updated = parsed.item ?? parsed.items.find(item => item.id === target.id);
      if (!updated || updated.status !== "queued" || updated.mode !== "steer" || updated.revision !== target.revision + 1) {
        throw new Error(`Follow-up #${index} could not be promoted to steer.`);
      }
    }
    const headline = sub === "rm"
      ? `Removed queued follow-up #${index} (${shortTuiId(target.id)})`
      : `Promoted follow-up #${index} to steer (${shortTuiId(target.id)})`;
    return appendTuiCells(
      {
        ...state,
        followUps: parsed.items,
        followUpsPausedReason: parsed.pausedReason,
        statusNotice: headline,
      },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, formatFollowUpLines(parsed.items, parsed.pausedReason))],
    );
  }

  const created = await api.json<unknown>(
    `/sessions/${encodeURIComponent(sessionId)}/followups`,
    { requestId: randomUUID(), revision: 1, text: trimmedArg, mode: "queue" },
    signal,
    undefined,
    "POST",
  );
  const parsed = parseFollowUpPayload(created, state.followUps);
  const headline = `Queued next-turn follow-up on session ${shortTuiId(sessionId)}`;
  return appendTuiCells(
    {
      ...state,
      followUps: parsed.items,
      followUpsPausedReason: parsed.pausedReason,
      statusNotice: headline,
    },
    [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, formatFollowUpLines(parsed.items, parsed.pausedReason))],
  );
}

export async function handleWaveP1SlashCommand(
  api: ClientApi,
  state: TuiState,
  name: string,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<{ handled: true; state: TuiState; refreshSnapshot?: boolean } | { handled: false }> {
  switch (name) {
    case "switch": {
      const parsed = parseSwitchArgs(trimmedArg, state.snapshot.providerAccounts);
      const threadId = await resolveCurrentThreadId(api, state, signal);
      const response = await api.json<ThreadSwitchResponse>(
        `/threads/${encodeURIComponent(threadId)}/switch`,
        { requestId: randomUUID(), ...parsed },
        signal,
        undefined,
        "POST",
      );
      return { handled: true, state: applyThreadSwitchState(state, response, commandLabel), refreshSnapshot: true };
    }
    case "model": {
      if (!trimmedArg) throw new Error("Usage: /model <model-id>");
      const threadId = await resolveCurrentThreadId(api, state, signal);
      const response = await api.json<ThreadSwitchResponse>(
        `/threads/${encodeURIComponent(threadId)}/switch`,
        { requestId: randomUUID(), model: trimmedArg },
        signal,
        undefined,
        "POST",
      );
      return { handled: true, state: applyThreadSwitchState(state, response, commandLabel), refreshSnapshot: true };
    }
    case "effort": {
      if (!trimmedArg) throw new Error("Usage: /effort <low|medium|high|xhigh>");
      const effort = parseEffort(trimmedArg);
      const threadId = await resolveCurrentThreadId(api, state, signal);
      const response = await api.json<ThreadSwitchResponse>(
        `/threads/${encodeURIComponent(threadId)}/switch`,
        { requestId: randomUUID(), effort },
        signal,
        undefined,
        "POST",
      );
      return { handled: true, state: applyThreadSwitchState(state, response, commandLabel), refreshSnapshot: true };
    }
    case "sprite": {
      const nextState = await handleSpriteCommand(api, state, trimmedArg, commandLabel, signal);
      return { handled: true, state: nextState };
    }
    case "move": {
      if (!trimmedArg) throw new Error("Usage: /move <cloud|laptop|sprite>");
      const targetLocation = parseLocation(trimmedArg);
      const sessionId = resolveCurrentSessionId(state);
      if (!sessionId) throw new Error("Focus a session before running /move.");
      const receipt = await api.json<ThreadMoveReceipt>(
        `/sessions/${encodeURIComponent(sessionId)}/move`,
        { requestId: randomUUID(), targetLocation },
        signal,
        undefined,
        "POST",
      );
      const nextFocus: TuiTaskFocus = {
        kind: "session",
        id: receipt.targetSessionId,
        title: state.focus?.title ?? `session ${shortTuiId(receipt.targetSessionId)}`,
        projectLabel: state.focus?.projectLabel ?? selectedProjectOf(state)?.repoName ?? "workspace",
      };
      const lines = [
        `Target session: ${receipt.targetSessionId}`,
        `Target cwd: ${receipt.targetCwd}${receipt.detachedWorktree ? " (detached worktree)" : ""}`,
        ...receipt.milestones.map(item => `[host receipt] ${item.milestone} · ${item.at}`),
      ];
      const nextState = appendTuiCells(
        {
          ...state,
          selectedSessionId: receipt.targetSessionId,
          focus: nextFocus,
          openPrompt: null,
          statusNotice: `Moved thread to ${targetLocation} (session ${shortTuiId(receipt.targetSessionId)}).`,
        },
        [
          tuiCell("owner-input", commandLabel),
          tuiCell("host-receipt", `Moved thread ${shortTuiId(receipt.sourceThreadId)} to ${targetLocation}`, lines, `session:${receipt.targetSessionId}`),
        ],
      );
      return { handled: true, state: nextState, refreshSnapshot: true };
    }
    case "queue": {
      const nextState = await handleQueueCommand(api, state, trimmedArg, commandLabel, signal);
      return { handled: true, state: nextState };
    }
    case "steer": {
      if (state.focus && state.focus.kind !== "session") {
        return { handled: false };
      }
      if (!trimmedArg) throw new Error("Usage: /steer <in-turn instruction>");
      const sessionId = resolveCurrentSessionId(state);
      if (!sessionId) {
        throw new Error("Focus a mission, team, goal, or session before running /steer.");
      }
      const focusedSession = state.snapshot.focusedDetail?.kind === "session" && state.snapshot.focusedDetail.session.id === sessionId
        ? state.snapshot.focusedDetail.session
        : state.snapshot.sessions.find(item => item.id === sessionId);
      if (focusedSession?.managedBy || focusedSession?.team) {
        throw new Error("This session belongs to a mission or team. Focus the owning mission or team to steer.");
      }
      const created = await api.json<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/followups`,
        { requestId: randomUUID(), revision: 1, text: trimmedArg, mode: "steer" },
        signal,
        undefined,
        "POST",
      );
      const parsed = parseFollowUpPayload(created, state.followUps);
      const headline = `Sent in-turn steer follow-up on session ${shortTuiId(sessionId)}`;
      const nextState = appendTuiCells(
        {
          ...state,
          followUps: parsed.items,
          followUpsPausedReason: parsed.pausedReason,
          statusNotice: headline,
        },
        [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, [trimmedArg], `session:${sessionId}`)],
      );
      return { handled: true, state: nextState };
    }
    default:
      return { handled: false };
  }
}

export async function syncWaveP1State(
  api: ClientApi,
  state: TuiState,
  signal?: AbortSignal,
): Promise<Partial<Pick<TuiState, "activeThread" | "followUps" | "followUpsPausedReason" | "soloSpriteBudget" | "selectedSessionId">>> {
  const sessionId = resolveCurrentSessionId(state);
  const focusedSession = state.snapshot.focusedDetail?.kind === "session"
    ? state.snapshot.focusedDetail.session
    : sessionId
      ? state.snapshot.sessions.find(item => item.id === sessionId)
      : undefined;
  const threadId =
    focusedSession?.threadId ??
    (state.activeThread?.id && (!sessionId || state.activeThread.sessionIds.includes(sessionId)) ? state.activeThread.id : undefined);
  const needsBudget =
    state.defaultExecutionLocation === "sprite" ||
    focusedSession?.execution?.location === "sprite" ||
    focusedSession?.executionLocation === "sprite";

  const [queue, thread, budget] = await Promise.all([
    sessionId
      ? api
          .json<FollowUpQueueState>(`/sessions/${encodeURIComponent(sessionId)}/followups`, undefined, signal)
          .catch(error => (isEndpointUnavailable(error) ? null : undefined))
      : Promise.resolve(undefined),
    threadId
      ? api
          .json<Thread>(`/threads/${encodeURIComponent(threadId)}`, undefined, signal)
          .catch(error => (isEndpointUnavailable(error) ? null : undefined))
      : Promise.resolve(undefined),
    needsBudget
      ? api
          .json<SoloSpriteBudgetStatus>("/solo-sprites/status", undefined, signal)
          .catch(error => (isEndpointUnavailable(error) ? null : undefined))
      : Promise.resolve(undefined),
  ]);

  const patch: Partial<Pick<TuiState, "activeThread" | "followUps" | "followUpsPausedReason" | "soloSpriteBudget" | "selectedSessionId">> = {};
  if (sessionId && state.selectedSessionId !== sessionId) {
    patch.selectedSessionId = sessionId;
  }
  if (queue) {
    patch.followUps = queue.items;
    patch.followUpsPausedReason = queue.paused ? (queue.pauseReason ?? "paused") : undefined;
  }
  if (thread !== undefined) {
    patch.activeThread = thread;
  }
  if (budget !== undefined) {
    patch.soloSpriteBudget = budget;
  }
  return patch;
}
