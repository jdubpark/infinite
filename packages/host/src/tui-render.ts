import { createObserverMemory, evaluateFocusSteering, observeHostSnapshot } from "./tui-observe.js";
import {
  buildLiveSwarmStatusRow,
  buildSwarmDetailLines,
  buildTuiSwarmModel,
  createInitialSwarmBoardState,
  filterSwarmModel,
  SWARM_FILTERS,
} from "./tui-swarm.js";
import type { Session, WorkerState } from "./types.js";
import type {
  TuiAuthorityKind, TuiFocusedDetail, TuiHostSnapshot, TuiLaunchMode, TuiOpenPrompt, TuiOverlayView,
  TuiProjectChoice, TuiRenderedFrame, TuiState, TuiSwarmPane, TuiTaskFocus, TuiTranscriptCell,
} from "./tui-types.js";

const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
const cleanDraft = (text: string) => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
const shortId = (id: string) => clean(id).slice(0, 8);
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ascii = /^[\x20-\x7e]*$/;
const markOnly = /^[\p{Mark}\p{Cf}]*$/u;
const emoji = /\p{Emoji_Presentation}|[\u20e3\ufe0f]/u;

function graphemeWidth(text: string): number {
  if (ascii.test(text)) return text.length;
  if (markOnly.test(text)) return 0;
  const code = text.codePointAt(0)!;
  if (emoji.test(text) || (code >= 0x1100 && (
    code <= 0x115f || code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xa960 && code <= 0xa97c) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6b) || (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x16fe0 && code <= 0x16fff) ||
    (code >= 0x17000 && code <= 0x18dff) || (code >= 0x1aff0 && code <= 0x1b2ff) ||
    (code >= 0x1f200 && code <= 0x1f251) || (code >= 0x20000 && code <= 0x3fffd)
  ))) return 2;
  return 1;
}

function* glyphs(text: string): Generator<string> {
  if (ascii.test(text)) yield* text;
  else for (const { segment } of segmenter.segment(text)) yield segment;
}

function width(text: string): number {
  if (ascii.test(text)) return text.length;
  let cells = 0;
  for (const glyph of glyphs(text)) cells += graphemeWidth(glyph);
  return cells;
}

function take(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (ascii.test(text)) return text.slice(0, limit);
  let used = 0;
  let end = 0;
  for (const glyph of glyphs(text)) {
    used += graphemeWidth(glyph);
    if (used > limit) break;
    end += glyph.length;
  }
  return text.slice(0, end);
}

function clipped(text: string, limit: number): string {
  if (limit <= 0) return "";
  const part = take(text, limit);
  return part === text ? text : take(part, limit - 1) + "…";
}

const sgr = { normal: "", bold: "1", muted: "2", accent: "1;36", blue: "34", good: "32",
  amber: "1;33", danger: "1;31", selected: "1;7;36" };
type Tone = keyof typeof sgr;
type Span = { text: string; tone: Tone };
type Row = Span[];
const span = (text: string, tone: Tone = "normal"): Span => ({ text: clean(text), tone });
const gap = span(" · ", "muted");

function fit(row: Row, columns: number): Row {
  const result: Row = [];
  let remaining = columns;
  for (const item of row) {
    const part = take(item.text, remaining);
    if (part) {
      result.push({ ...item, text: part });
      remaining -= width(part);
    }
    if (part === item.text) continue;
    while (remaining === 0 && result.length) {
      const last = result.pop()!;
      const lastWidth = width(last.text);
      if (!lastWidth) continue;
      last.text = take(last.text, lastWidth - 1);
      result.push(last);
      break;
    }
    result.push(span("…", "muted"));
    break;
  }
  return result;
}

function projectName(project?: TuiProjectChoice): string {
  if (!project) return "Select project";
  const names = [project.groupName || project.groupId, project.repoName || project.repoProjectId, project.checkoutName || project.checkoutId];
  return [...new Set(names.filter(Boolean))].join("/") + (project.boundToCwd ? " [cwd]" : "");
}

function focusedRecord(snapshot: TuiHostSnapshot, focus: TuiTaskFocus | null) {
  const detail = snapshot.focusedDetail;
  if (!focus || detail?.kind !== focus.kind) return undefined;
  const record = recordOf(detail);
  return record.id === focus.id ? record : undefined;
}

function recordOf(detail: TuiFocusedDetail) {
  switch (detail.kind) {
    case "mission": return detail.mission;
    case "team": return detail.team;
    case "goal": return detail.goal;
    case "session": return detail.session;
  }
}

function gateActive(gate: TuiHostSnapshot["halted"], project: TuiProjectChoice | undefined): boolean {
  return Boolean(gate?.host || (project && gate?.projectIds.some(id =>
    id === project.groupId || id === project.repoProjectId || id === project.checkoutId)));
}

function quotaPills(snapshot: TuiHostSnapshot): Row {
  const pools = snapshot.quotaPools ?? snapshot.providerAccounts?.quotaPools ?? [];
  const pills: Row = [];
  for (const pool of pools) {
    if (pool.status === "limited") {
      pills.push(span(` [pool:${pool.quotaPoolId} LIMITED]`, "danger"));
      continue;
    }
    const maxUsed = pool.windows.reduce(
      (max, win) => (Number.isFinite(win.usedPercent) ? Math.max(max, win.usedPercent) : max),
      0,
    );
    if (maxUsed >= 80) {
      pills.push(span(` [pool:${pool.quotaPoolId} ${Math.round(maxUsed)}%]`, "amber"));
    }
  }
  return pills.slice(0, 2);
}

function spritePort(previewUrl: string | undefined): string {
  if (!previewUrl) return "8080";
  try {
    const parsed = new URL(previewUrl);
    return parsed.port || "8080";
  } catch {
    const match = /:(\d{2,5})(?:\/|$)/.exec(previewUrl);
    return match?.[1] ?? "8080";
  }
}

function spriteBadgeForSession(session?: Session & Partial<WorkerState>): Span | null {
  if (!session) return null;
  const location = session.execution?.location ?? session.executionLocation ?? session.runtime?.location;
  if (location !== "sprite") return null;
  const exec = session.execution?.location === "sprite" ? session.execution : undefined;
  const spriteState = exec?.state ?? "online";
  if (spriteState === "warm" || spriteState === "cold") {
    return span(` [sprite:${spriteState} zzz $0/hr]`, "muted");
  }
  if (spriteState === "paused" || spriteState === "held") {
    return span(` [sprite:${spriteState}]`, "amber");
  }
  const port = spritePort(exec?.previewUrl ?? session.spritePreviewUrl);
  return span(` [sprite:${spriteState} :${port}]`, "good");
}

function hostHeader(
  snapshot: TuiHostSnapshot,
  project: TuiProjectChoice | undefined,
  columns: number,
  state?: Pick<TuiState, "defaultExecutionLocation" | "followUps" | "followUpsPausedReason" | "focus">,
): Row {
  const gate: Row = [];
  if (gateActive(snapshot.halted, project)) gate.push(span(" [HALTED]", "danger"));
  if (gateActive(snapshot.fuseOpen, project)) gate.push(span(" [FUSE OPEN]", "danger"));
  if (state?.defaultExecutionLocation === "sprite" && state.focus?.kind !== "session") {
    gate.push(span(" [sprite]", "accent"));
  }
  const queuedCount = (state?.followUps ?? []).filter(item => item.status === "queued").length;
  if (queuedCount > 0) gate.push(span(` [queued: ${queuedCount}]`, "accent"));
  if (state?.followUpsPausedReason) gate.push(span(` [paused: ${state.followUpsPausedReason}]`, "amber"));
  gate.push(...quotaPills(snapshot));
  const count = snapshot.decisionQueue.length;
  const inbox = span(count ? `● ${count} needs input` : "0 waiting", count ? "amber" : "muted");
  const brand = span("◆ Infinite", "accent");
  const context = [snapshot.machineLabel, snapshot.role, projectName(project)].filter(Boolean).map(clean).join(" · ");
  const budget = columns - width(brand.text + gap.text + gap.text + inbox.text) - gate.reduce((n, item) => n + width(item.text), 0);
  if (budget < 2) return [brand, ...gate, gap, inbox];
  return [brand, gap, span(clipped(context, budget)), ...gate, gap, inbox];
}

const modes: TuiLaunchMode[] = ["mission", "ask", "team", "goal", "session"];
type ModeState = Pick<TuiState, "launchMode" | "sessionProvider" | "teamProvider" | "defaultExecutionLocation">;

function modeLabel(mode: TuiLaunchMode, state: ModeState): string {
  if (mode === "session") return `session:${state.sessionProvider}${state.defaultExecutionLocation === "sprite" ? ":sprite" : ""}`;
  if (mode === "team" && state.teamProvider) return `team:${state.teamProvider}`;
  return mode;
}

function modeBar(state: ModeState): Row {
  const result: Row = [];
  for (const mode of modes) {
    const label = modeLabel(mode, state);
    if (result.length) result.push(span("  "));
    result.push(mode === state.launchMode ? span(`[${label}]`, "accent") : span(label, "muted"));
  }
  result.push(gap, span("Tab switches mode", "muted"));
  return result;
}

function focusBar(snapshot: TuiHostSnapshot, focus: TuiTaskFocus): Row {
  const record = focusedRecord(snapshot, focus);
  const task = snapshot.tasks.find(item => item.kind === focus.kind && item.id === focus.id);
  const status = record?.status ?? task?.status ?? "loading";
  const detailSession = snapshot.focusedDetail?.kind === "session" && snapshot.focusedDetail.session.id === focus.id
    ? snapshot.focusedDetail.session
    : undefined;
  const focusedSession = focus.kind === "session"
    ? (detailSession ?? snapshot.sessions.find(item => item.id === focus.id))
    : undefined;
  const spriteBadge = spriteBadgeForSession(focusedSession);
  const row: Row = [
    span(`[${focus.kind.toUpperCase()} ${shortId(focus.id)} · ${status}]`, status === "needs-input" ? "amber" : "accent"),
  ];
  if (spriteBadge) row.push(spriteBadge);
  row.push(
    span(` ${record?.title ?? focus.title}`, "bold"),
    gap,
    span(focus.projectLabel, "muted"),
    gap,
    span("Esc / /new for new task", "muted"),
  );
  return row;
}

function welcome(snapshot: TuiHostSnapshot, project: TuiProjectChoice | undefined, now?: number, height = Infinity): Row[] {
  const compact = height < 12;
  const source = span(project?.sourceSummary || "No source summary available");
  const rows: Row[] = compact
    ? height > 5 ? [[span("Workspace  ", "accent"), span(projectName(project)), gap, source]] : []
    : [[span("Welcome to Infinite", "bold")], [span("Target  ", "muted"), span(projectName(project), "accent")],
      [span("Source  ", "muted"), source], [], [span("Live workspace", "bold")]];
  const buckets = [
    ["Needs input", snapshot.tasks.filter(task => task.needsInput || task.bucket === "needs-input"), "amber"],
    ["Working", snapshot.tasks.filter(task => task.bucket === "working"), "blue"],
    ["Ready for review", snapshot.tasks.filter(task => task.bucket === "review"), "good"],
    ["Cloud sessions", snapshot.sessions.filter(session => session.status === "running" && !session.archivedAt
      && (session.executionLocation ?? session.runtime?.location ?? (session.workspace ? "laptop" : "cloud")) === "cloud"), "blue"],
  ] as const;
  for (const [label, items, tone] of buckets) {
    const row = [span(label.padEnd(17), items.length ? tone : "muted"), span(String(items.length), "bold")];
    for (const item of items.slice(0, 2)) row.push(gap, span(`@${shortId(item.id)} ${item.title}`));
    rows.push(row);
  }
  if (snapshot.pollError) rows.push([span(`Refresh failed · ${snapshot.pollError}`, "danger")]);
  else if (snapshot.lastPolledAt && now !== undefined) {
    const seconds = Math.floor((now - Date.parse(snapshot.lastPolledAt)) / 1000);
    if (seconds >= 15) rows.push([span(`Last poll ${seconds}s ago`, "muted")]);
  }
  if (!compact) rows.push([]);
  rows.push([span("Type an objective and press Enter to start.", "bold")],
    [span("/ commands · @ focus · Ctrl+T tasks · Alt+I inbox · Ctrl+P project", "muted")]);
  return rows;
}

const tags: Record<TuiAuthorityKind, [string, Tone]> = {
  "owner-input": ["❯ ", "accent"],
  "host-receipt": ["◆ [host receipt] ", "good"],
  "agent-claim": ["◇ [agent claim] ", "blue"],
  "evaluator-assessment": ["◈ [provisional assessment] ", "blue"],
  "decision-needed": ["? [needs your input] ", "amber"],
  "system-notice": ["• ", "muted"],
  error: ["✕ ", "danger"],
};

function wrapped(text: string, prefix: Span, columns: number): Row[] {
  const rows: Row[] = [];
  let leader = prefix;
  let capacity = columns - width(leader.text);
  let line = "";
  let used = 0;
  let space = -1;
  for (const glyph of glyphs(clean(text))) {
    const size = graphemeWidth(glyph);
    if (used + size > capacity) {
      const split = space > 0 && glyph !== " " ? space : line.length;
      rows.push([leader, span(line.slice(0, split))]);
      leader = span("  ");
      capacity = columns - 2;
      line = line.slice(split).trimStart();
      used = width(line);
      space = -1;
      if (!line && glyph === " ") continue;
    }
    if (glyph === " ") space = line.length;
    line += glyph;
    used += size;
  }
  if (line || !rows.length) rows.push([leader, span(line)]);
  return rows;
}

const wrappedCells = new WeakMap<TuiTranscriptCell, {
  columns: number; headline: string; authority: TuiAuthorityKind; lines: string[]; rows: Row[];
}>();

function cellRows(cell: TuiTranscriptCell, columns: number): Row[] {
  const cached = wrappedCells.get(cell);
  if (cached && cached.columns === columns && cached.authority === cell.authority && cached.headline === cell.headline
    && cached.lines.length === cell.lines.length && cached.lines.every((line, i) => cell.lines[i] === line)) return cached.rows;
  const [tag, tone] = tags[cell.authority];
  const headline = cell.authority === "host-receipt" && cell.headline.toLowerCase().startsWith("[host receipt] ")
    ? cell.headline.slice("[host receipt] ".length)
    : cell.headline;
  const rows = wrapped(headline, span(tag, tone), columns);
  for (const line of cell.lines) {
    for (const part of line.split("\n")) {
      for (const row of wrapped(part, span("  "), columns)) rows.push(row);
    }
  }
  wrappedCells.set(cell, { columns, headline: cell.headline, authority: cell.authority, lines: cell.lines.slice(), rows });
  return rows;
}

function transcriptRows(cells: readonly TuiTranscriptCell[], columns: number): Row[] {
  const rows: Row[] = [];
  for (const cell of cells) {
    for (const row of cellRows(cell, columns)) rows.push(row);
  }
  return rows;
}

function overlayRows(overlay: TuiOverlayView, maxRows: number, columns: number): Row[] {
  const header = [span(overlay.title, "accent")];
  if (overlay.tabs?.length) {
    header.push(gap);
    for (const tab of overlay.tabs) header.push(tab.active ? span(`[${tab.label}] `, "bold") : span(`${tab.label} `, "muted"));
  }
  if (overlay.hint) header.push(gap, span(overlay.hint, "muted"));
  const rows = [header];
  if (!overlay.items.length) return [...rows, [span(overlay.emptyText, "muted")]];
  const count = Math.min(maxRows - 1, 6, overlay.items.length);
  const selected = Math.max(0, overlay.items.findIndex(item => item.selected));
  const start = Math.min(overlay.items.length - count, Math.max(0, selected - Math.floor(count / 2)));
  for (const item of overlay.items.slice(start, start + count)) {
    const badge = item.badge ? clipped(clean(item.badge), Math.floor(columns / 3)) : "";
    const label = clipped(clean(item.label), columns - 2 - (badge ? width(badge) + 3 : 0));
    const row = [span(item.selected ? "▸ " : "  ", "accent"), span(label, item.selected ? "selected" : "normal")];
    if (badge) row.push(gap, span(badge, "bold"));
    if (item.detail) row.push(gap, span(item.detail, "muted"));
    rows.push(row);
  }
  return rows;
}

function steerable(state: TuiState): boolean {
  if (!state.focus || !state.snapshot.focusedDetail || !focusedRecord(state.snapshot, state.focus)) return false;
  return evaluateFocusSteering(state).ok;
}

function promptTarget(prompt: TuiOpenPrompt): string {
  switch (prompt.kind) {
    case "mission": return prompt.missionId;
    case "team": return prompt.teamId;
    case "session": return prompt.sessionId;
  }
}

function composerContext(state: TuiState, project: TuiProjectChoice | undefined): { prefix: string; hint: string; tone: Tone } {
  if (state.pendingMutation) {
    if (state.pendingMutation.phase === "submitting") {
      return {
        prefix: `! [sending ${shortId(state.pendingMutation.requestId)}] `,
        hint: "Waiting for host confirmation…",
        tone: "amber",
      };
    }
    return {
      prefix: `! [retry ${shortId(state.pendingMutation.requestId)}] `,
      hint: "Enter to retry · Esc to discard · /status",
      tone: "amber",
    };
  }
  if (state.openPrompt) return { prefix: `? [answer ${state.openPrompt.kind} ${shortId(promptTarget(state.openPrompt))}] `,
    hint: state.openPrompt.kind === "session" && state.openPrompt.terminalOnly ? "/attach to answer in the terminal" : "Your answer…", tone: "amber" };
  if (state.focus) {
    const canSteer = steerable(state);
    return { prefix: `❯ [${canSteer ? "steer" : "view"} ${state.focus.kind} ${shortId(state.focus.id)}] `,
      hint: canSteer ? "Give a direction…" : "/status for details", tone: "accent" };
  }
  const projectShort = project?.checkoutName || project?.repoName || project?.groupName || "select project";
  return { prefix: `❯ [${modeLabel(state.launchMode, state)} · ${projectShort}] `, hint: "Type an objective…", tone: "accent" };
}

function composerRows(state: TuiState, project: TuiProjectChoice | undefined, columns: number, limit: number) {
  const chips = state.composer.chips ?? [];
  const reserveChipRow = chips.length > 0 && limit >= 2;
  const textLimit = reserveChipRow ? limit - 1 : limit;
  const context = composerContext(state, project);
  const prefix = clipped(clean(context.prefix.trimEnd()), columns - 4) + " ";
  const draft = cleanDraft(state.composer.text);
  const cursor = Math.min(draft.length, Math.max(0, Math.floor(state.composer.cursor) || 0));
  const rows: Row[] = [[span(prefix, context.tone)]];
  let used = width(prefix);
  let cursorLine = 0;
  let cursorCol = used + 1;
  let offset = 0;
  let content = "";
  const nextLine = () => {
    rows[rows.length - 1].push(span(content));
    rows.push([]);
    used = 0;
    content = "";
  };
  for (const glyph of glyphs(draft)) {
    const newline = glyph === "\n";
    const size = newline ? 0 : graphemeWidth(glyph);
    if (!newline && used + size > columns) nextLine();
    if (cursor >= offset && cursor < offset + glyph.length) {
      const beforeCursor = glyph.slice(0, cursor - offset).replace(/[\ud800-\udbff]$/, "");
      const caret = used + Math.min(size, width(beforeCursor));
      cursorLine = rows.length - 1 + Number(caret === columns);
      cursorCol = caret === columns ? 1 : caret + 1;
    }
    if (newline) nextLine();
    else {
      content += glyph;
      used += size;
    }
    offset += glyph.length;
  }
  if (cursor === draft.length) {
    if (used === columns) nextLine();
    cursorLine = rows.length - 1;
    cursorCol = used + 1;
  }
  rows[rows.length - 1].push(span(content));
  if (cursorLine === rows.length) rows.push([]);
  if (!draft) {
    rows[0].push(span(chips.length && !reserveChipRow ? `${chips.map(c => `[${c.label}]`).join(" ")} · ${context.hint}` : context.hint, "muted"));
  }
  const start = Math.max(0, Math.min(rows.length - textLimit, cursorLine - Math.floor(textLimit / 2)));
  const sliced = rows.slice(start, start + textLimit);
  if (reserveChipRow) {
    const chipSummary = chips.map(c => `[${c.label}]`).join(" ");
    const chipRow: Row = [span("📎 ", "accent"), span(clipped(chipSummary, Math.max(10, columns - 4)), "blue")];
    return { rows: [chipRow, ...sliced], cursorLine: cursorLine - start + 1, cursorCol };
  }
  return { rows: sliced, cursorLine: cursorLine - start, cursorCol };
}

function footer(state: TuiState): Row {
  if (state.busyLabel) return [span(state.busyLabel, "accent")];
  if (state.statusNotice) return [span(state.statusNotice, "bold")];
  if (state.snapshot.pollError) return [span(`Refresh failed · ${state.snapshot.pollError}`, "danger")];
  if (state.pendingMutation) {
    return [
      span(
        state.pendingMutation.phase === "submitting"
          ? "Waiting for host confirmation…"
          : "Enter retry · Esc discard · /status",
        "amber",
      ),
    ];
  }
  if (state.openPrompt?.kind === "session" && state.openPrompt.terminalOnly) return [span("/attach to answer · /inbox decisions", "amber")];
  const submit = state.openPrompt ? "answer" : "send";
  return [span(`Enter ${submit} · \\+Enter newline · / commands · @ focus · Ctrl+T tasks · Ctrl+P project · Ctrl+D quit`, "muted")];
}

function padText(text: string, columns: number): string {
  const c = clipped(clean(text), columns);
  const used = width(c);
  return used < columns ? c + " ".repeat(columns - used) : c;
}

function paintSpan(text: string, tone: Tone, color: boolean): string {
  return color && sgr[tone] ? `\x1b[${sgr[tone]}m${text}\x1b[0m` : text;
}

function renderSwarmBoardFrame(
  state: TuiState,
  options: { columns: number; rows: number; color: boolean; synchronized?: boolean },
): TuiRenderedFrame {
  const columns = Math.max(32, Math.floor(Number.isFinite(options.columns) ? options.columns : 0) || 80);
  const height = Math.max(10, Math.floor(Number.isFinite(options.rows) ? options.rows : 0) || 24);
  const board = state.swarmBoard ?? createInitialSwarmBoardState();
  const model = buildTuiSwarmModel(state);
  const filtered = filterSwarmModel(model, board.filter);
  const rosterIdx = Math.max(0, Math.min(board.rosterIndex, Math.max(0, filtered.roster.length - 1)));
  const postIdx = Math.max(0, Math.min(board.postIndex, Math.max(0, filtered.posts.length - 1)));
  const selectedRoster = filtered.roster[rosterIdx];
  const selectedPost = filtered.posts[postIdx];

  const headerPlain = padText(
    `◆ Swarm Board · ${model.runningWorkers}/${Math.max(model.workerCount, model.roster.length)}w · ${model.habitats.summary} · ${model.claimCount} [claim] · ${model.receiptCount} [receipt] · Filter: ${board.filter}${board.zoomed ? " · [ZOOMED]" : ""}`,
    columns,
  );
  const rosterLines: { text: string; tone: Tone; itemIndex?: number }[] = [];
  if (!filtered.roster.length) {
    rosterLines.push({ text: "No roster items match filter.", tone: "muted" });
  } else {
    filtered.roster.forEach((item, i) => {
      const baseTone: Tone = i === rosterIdx ? "selected" : item.needsYou ? "amber" : item.authority === "receipt" ? "good" : "blue";
      rosterLines.push({
        text: `${i === rosterIdx ? "▸ " : "  "}${item.kind === "member" ? "· " : ""}${item.role} ${item.title}`,
        tone: baseTone,
        itemIndex: i,
      });
      rosterLines.push({
        text: `   ${item.habitat} ${item.badge} (${item.model})`,
        tone: i === rosterIdx ? "selected" : "muted",
      });
    });
  }

  const postLines: { text: string; tone: Tone; itemIndex?: number }[] = [];
  if (!filtered.posts.length) {
    postLines.push({ text: "No board posts match filter.", tone: "muted" });
  } else {
    let insertedNew = false;
    filtered.posts.forEach((post, i) => {
      if (post.unread && !insertedNew) {
        insertedNew = true;
        postLines.push({ text: "─── New ───", tone: "amber" });
      }
      const seqTag = post.seq > 0 ? `#${post.seq} ` : "";
      const mentionTag = post.mentions.length ? `${post.mentions.join(" ")} ` : "";
      postLines.push({
        text: `${i === postIdx ? "▸ " : "  "}${seqTag}${post.badge} ${post.author}`,
        tone: i === postIdx ? "selected" : post.needsYou ? "amber" : post.authority === "receipt" ? "good" : "normal",
        itemIndex: i,
      });
      postLines.push({
        text: `   ${mentionTag}${post.summary}`,
        tone: i === postIdx ? "selected" : "muted",
      });
    });
  }

  const rawDetail = buildSwarmDetailLines(state, board, selectedRoster, selectedPost);
  const bodyRows = Math.max(3, height - 4);
  const plainLines: string[] = [headerPlain];
  const ansiLines: string[] = [paintSpan(headerPlain, "accent", options.color)];
  const paneTitle = (pane: TuiSwarmPane): string => {
    const tag = board.activePane === pane ? "*" : " ";
    if (pane === "roster") return `${tag}Roster (${filtered.roster.length})`;
    if (pane === "posts") return `${tag}Board Posts (${filtered.posts.length}${model.unreadPosts ? ` · ${model.unreadPosts} new` : ""})`;
    return `${tag}Message & Diff`;
  };

  if (board.zoomed) {
    const title = padText(`${paneTitle(board.activePane)} [ZOOMED]`, columns);
    plainLines.push(title);
    ansiLines.push(paintSpan(title, "accent", options.color));
    const source: { text: string; tone: Tone }[] = board.activePane === "roster"
      ? rosterLines
      : board.activePane === "posts"
        ? postLines
        : rawDetail.flatMap(line => wrapped(line, span(""), columns).map(r => ({ text: r.map(s => s.text).join(""), tone: "normal" as Tone })));
    const focusRow = board.activePane === "roster"
      ? Math.max(0, rosterLines.findIndex(line => line.itemIndex === rosterIdx))
      : board.activePane === "posts"
        ? Math.max(0, postLines.findIndex(line => line.itemIndex === postIdx))
        : Math.min(Math.max(0, board.detailScroll), Math.max(0, source.length - 1));
    const start = board.activePane === "detail"
      ? Math.min(Math.max(0, board.detailScroll), Math.max(0, source.length - bodyRows))
      : Math.max(0, Math.min(source.length - bodyRows, focusRow - Math.floor(bodyRows / 2)));
    for (let r = 0; r < bodyRows; r += 1) {
      const entry = source[start + r];
      const cell = padText(entry?.text ?? "", columns);
      plainLines.push(cell);
      ansiLines.push(paintSpan(cell, entry?.tone ?? "normal", options.color));
    }
  } else {
    const usable = Math.max(9, columns - 2);
    const w1 = Math.max(3, Math.floor(usable * 0.32));
    const w2 = Math.max(3, Math.floor(usable * 0.34));
    const w3 = Math.max(3, usable - w1 - w2);
    const h1 = padText(paneTitle("roster"), w1);
    const h2 = padText(paneTitle("posts"), w2);
    const h3 = padText(paneTitle("detail"), w3);
    plainLines.push(`${h1}│${h2}│${h3}`);
    ansiLines.push(
      paintSpan(h1, board.activePane === "roster" ? "accent" : "bold", options.color) +
        paintSpan("│", "muted", options.color) +
        paintSpan(h2, board.activePane === "posts" ? "accent" : "bold", options.color) +
        paintSpan("│", "muted", options.color) +
        paintSpan(h3, board.activePane === "detail" ? "accent" : "bold", options.color),
    );
    const detailWrapped = rawDetail.flatMap(line => wrapped(line, span(""), w3).map(r => r.map(s => s.text).join("")));
    const rosterFocusRow = Math.max(0, rosterLines.findIndex(line => line.itemIndex === rosterIdx));
    const rStart = Math.max(0, Math.min(rosterLines.length - bodyRows, rosterFocusRow - Math.floor(bodyRows / 2)));
    const postFocusRow = Math.max(0, postLines.findIndex(line => line.itemIndex === postIdx));
    const pStart = Math.max(0, Math.min(postLines.length - bodyRows, postFocusRow - Math.floor(bodyRows / 2)));
    const dStart = Math.min(Math.max(0, board.detailScroll), Math.max(0, detailWrapped.length - bodyRows));
    for (let r = 0; r < bodyRows; r += 1) {
      const c1 = rosterLines[rStart + r];
      const c2 = postLines[pStart + r];
      const c3 = detailWrapped[dStart + r];
      const t1 = padText(c1?.text ?? "", w1);
      const t2 = padText(c2?.text ?? "", w2);
      const t3 = padText(c3 ?? "", w3);
      plainLines.push(`${t1}│${t2}│${t3}`);
      ansiLines.push(
        paintSpan(t1, c1?.tone ?? "normal", options.color) +
          paintSpan("│", "muted", options.color) +
          paintSpan(t2, c2?.tone ?? "normal", options.color) +
          paintSpan("│", "muted", options.color) +
          paintSpan(t3, "normal", options.color),
      );
    }
  }

  const noticeLine = padText(state.statusNotice || `Filters: ${SWARM_FILTERS.join(" | ")}`, columns);
  const footerLine = padText("j/k nav · Tab/h/l pane · p filter · z zoom · o/Enter focus · Alt+J decision · q/Esc/Alt+S close", columns);
  plainLines.push(noticeLine, footerLine);
  ansiLines.push(paintSpan(noticeLine, state.statusNotice ? "bold" : "muted", options.color), paintSpan(footerLine, "muted", options.color));
  const synchronized = options.color && options.synchronized !== false;
  const cursorRow = height;
  const cursorCol = 1;
  const ansi =
    (synchronized ? "\x1b[?2026h" : "") +
    "\x1b[H" +
    ansiLines.map(line => `${line}\x1b[K`).join("\n") +
    `\x1b[${cursorRow};${cursorCol}H\x1b[?25l` +
    (synchronized ? "\x1b[?2026l" : "");
  return { ansi, plainLines, cursorRow, cursorCol, maxScrollLines: 0 };
}

export function renderTuiFrame(
  state: TuiState,
  overlay: TuiOverlayView | null,
  options: { columns: number; rows: number; color: boolean; synchronized?: boolean; now?: number },
): TuiRenderedFrame {
  if (state.swarmBoard?.open) return renderSwarmBoardFrame(state, options);
  const columns = Math.max(32, Math.floor(Number.isFinite(options.columns) ? options.columns : 0) || 80);
  const height = Math.max(10, Math.floor(Number.isFinite(options.rows) ? options.rows : 0) || 24);
  const project = state.snapshot.projects.find(item => item.key === state.selectedProjectKey);
  const swarmRow = height >= 11 ? buildLiveSwarmStatusRow(state) : null;
  const swarmHeight = swarmRow ? 1 : 0;
  const composer = composerRows(state, project, columns, Math.max(1, Math.min(4, height - (overlay ? 8 : 6) - swarmHeight)));
  const drawer = overlay ? overlayRows(overlay, Math.max(2, height - composer.rows.length - 6 - swarmHeight), columns) : [];
  const viewport = Math.max(1, height - 4 - swarmHeight - composer.rows.length - drawer.length);
  const hasTranscript = state.transcript.length > 0;
  const body = hasTranscript ? transcriptRows(state.transcript, columns) : welcome(state.snapshot, project, options.now, viewport);
  const maxScrollLines = hasTranscript && body.length > viewport ? body.length - viewport + 1 : 0;
  const scroll = Math.min(maxScrollLines, Math.max(0, Math.floor(state.scrollLinesFromBottom) || 0));
  const end = hasTranscript ? body.length - scroll : viewport;
  const shown = body.slice(Math.max(0, end - viewport + Number(scroll > 0)), end);
  const rows = [hostHeader(state.snapshot, project, columns, state), state.focus ? focusBar(state.snapshot, state.focus) : modeBar(state), ...shown];
  while (rows.length < 2 + viewport - Number(scroll > 0)) rows.push([]);
  if (scroll) rows.push([span(`↓ ${scroll} newer lines below (PgDn or Ctrl+L to follow)`, "amber")]);
  rows.push(...drawer);
  if (swarmRow) rows.push(swarmRow);
  rows.push([span("─".repeat(columns), "muted")]);
  const cursorRow = rows.length + composer.cursorLine + 1;
  const cursorCol = composer.cursorCol;
  rows.push(...composer.rows, footer(state));
  const fitted = rows.map(row => fit(row, columns));
  const plainLines = fitted.map(row => row.map(item => item.text).join(""));
  const painted = fitted.map(row => row.map(({ text, tone }) => options.color && sgr[tone] ? `\x1b[${sgr[tone]}m${text}\x1b[0m` : text).join("") + "\x1b[K");
  const synchronized = options.color && options.synchronized !== false;
  const ansi = (synchronized ? "\x1b[?2026h" : "") + "\x1b[H" + painted.join("\n")
    + `\x1b[${cursorRow};${cursorCol}H\x1b[?25h` + (synchronized ? "\x1b[?2026l" : "");
  return { ansi, plainLines, cursorRow, cursorCol, maxScrollLines };
}

export function renderSnapshotPlain(
  snapshot: TuiHostSnapshot, focus: TuiTaskFocus | null, selectedProject?: TuiProjectChoice, now?: number,
): string {
  const project = selectedProject ?? snapshot.projects.find(item => item.boundToCwd) ?? snapshot.projects[0];
  const rows: Row[] = [hostHeader(snapshot, project, Number.MAX_SAFE_INTEGER)];
  if (focus) rows.push(focusBar(snapshot, focus));
  rows.push(...welcome(snapshot, project, now));
  if (snapshot.focusedDetail && focusedRecord(snapshot, focus)) {
    const cells = observeHostSnapshot(createObserverMemory(), snapshot, focus);
    rows.push([]);
    for (const row of transcriptRows(cells, 100)) rows.push(row);
  }
  return rows.map(row => row.map(item => item.text).join("")).join("\n");
}
